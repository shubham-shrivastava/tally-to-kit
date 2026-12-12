/**
 * Token faults: expiry, refreshes racing each other (Kit refresh tokens are
 * single-use), a lost refresh answer, an uninstall in Kit, a lapsed plan,
 * and tokens at rest.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { FakeKit } from "../helpers/fake-kit";
import {
  accountStatus,
  call,
  deliver,
  drain,
  drainWithRetries,
  install,
  queue,
  row,
  rows,
  runQueue,
  setupMapped,
  tokens,
} from "../helpers/app";
import { submission } from "../helpers/payloads";

async function deliverMany(
  conn: { id: string; secret: string },
  ids: string[],
) {
  for (const id of ids)
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: id, email: `${id}@example.com` }),
    );
}

/** The pair Kit holds as current: the newest access token and the unused refresh token. */
function currentPair(fake: FakeKit) {
  return {
    access_token: [...fake.accessTokens.keys()].at(-1)!,
    refresh_token: [...fake.refreshTokens].find(([, t]) => !t.used)![0],
  };
}

describe("the access token expires", () => {
  it("Kit answers 401 with 5 submissions waiting: exactly one refresh, all done", async () => {
    const { fake, conn } = await setupMapped();
    await deliverMany(conn, ["e0", "e1", "e2", "e3", "e4"]);
    fake.expireAllAccessTokens();
    await drain();
    expect(fake.refreshCalls).toBe(1);
    expect((await rows(conn.id)).map((r) => r.status)).toEqual(
      Array(5).fill("done"),
    );
  });

  it("our stored expiry passed: refreshed before calling Kit, so Kit never says 401", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await tokens(accountId).save({ ...currentPair(fake), expires_in: 0 });
    await deliverMany(conn, ["p0", "p1"]);
    await drain();
    expect(fake.refreshCalls).toBe(1);
    expect(fake.apiCalls((c) => c.status === 401)).toHaveLength(0);
    expect((await rows(conn.id)).every((r) => r.status === "done")).toBe(true);
  });
});

describe("many callers need a refresh at the same moment", () => {
  it("a caller that waited behind a refresh re-checks and does not refresh again", async () => {
    const { fake, accountId } = await setupMapped();
    const rejected = currentPair(fake).access_token;
    type WithRefresh = { refresh(rejected: string): Promise<string | null> };
    // One after the other, as blockConcurrencyWhile() runs them.
    const refreshTwice = async (o: unknown) => {
      const first = await (o as WithRefresh).refresh(rejected);
      return [first, await (o as WithRefresh).refresh(rejected)];
    };
    const [first, second] = await runInDurableObject(
      tokens(accountId),
      refreshTwice,
    );
    expect(fake.refreshCalls).toBe(1);
    expect(second).toBe(first);
  });

  it("callers rejected with the same token wait for one refresh and share its result", async () => {
    const { fake, accountId } = await setupMapped();
    const rejected = currentPair(fake).access_token;
    const t = tokens(accountId);
    const results = await Promise.all([
      t.accessToken(rejected),
      t.accessToken(rejected),
      t.accessToken(rejected),
    ]);
    expect(fake.refreshCalls).toBe(1);
    expect(new Set(results).size).toBe(1);
    expect(results[0]).not.toBe(rejected);
  });

  it("the settings page and the queue consumer together refresh exactly once", async () => {
    const { fake, conn, cookie, accountId } = await setupMapped();
    await deliverMany(conn, ["c0", "c1", "c2"]);
    fake.expireAllAccessTokens();
    const results = await Promise.all([
      call("/api/kit/resources", { cookie }),
      call("/api/kit/resources", { cookie }),
      drain(),
      tokens(accountId).accessToken("some-old-token"),
    ]);
    expect(fake.refreshCalls).toBe(1);
    expect(
      fake.requests.filter(
        (r) => r.path === "/v4/oauth/token" && r.status === 400,
      ),
    ).toHaveLength(0);
    expect((results[0] as Response).status).toBe(200);
    expect(await accountStatus(accountId)).toBe("active");
    expect((await rows(conn.id)).every((r) => r.status === "done")).toBe(true);
  });

  it("a slow 401 for a token that was already replaced does not refresh again", async () => {
    const { fake, cookie } = await setupMapped();
    fake.expireAllAccessTokens();
    fake.applyThenHang("GET /v4/tags", 1, 100); // this 401 lands after the refresh
    await Promise.all([
      call("/api/kit/resources", { cookie }),
      call("/api/kit/resources", { cookie }),
    ]);
    expect(fake.refreshCalls).toBe(1);
  });
});

describe("the refresh answer is lost after Kit rotated the pair", () => {
  it("the next refresh gets invalid_grant: parked until the creator signs in again, then done", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.loseNextRefresh();
    fake.expireAllAccessTokens();
    await deliverMany(conn, ["l1", "l2"]);
    const runs = await drainWithRetries();
    expect(fake.refreshCalls).toBe(2);
    expect(runs[0]!.retried.map((r) => r.job.submissionId)).toEqual(["l1"]);
    expect(await accountStatus(accountId)).toBe("needs_reauth");
    expect((await rows(conn.id)).map((r) => [r.status, r.reason])).toEqual([
      ["parked", "needs_reauth"],
      ["parked", "needs_reauth"],
    ]);

    await install(fake); // the creator signs in again
    expect(queue.sent).toHaveLength(2);
    await drain();
    expect((await rows(conn.id)).map((r) => r.status)).toEqual([
      "done",
      "done",
    ]);
    expect(await accountStatus(accountId)).toBe("active");
  });
});

describe("the creator uninstalled the app in Kit (every token revoked)", () => {
  it("parked and shown on the settings page; later submissions park without calling Kit; done after re-install", async () => {
    const { fake, conn, cookie } = await setupMapped();
    fake.revokeEverything();
    await deliverMany(conn, ["u1"]);
    await drain();
    expect(await row(conn.id, "u1")).toMatchObject({
      status: "parked",
      reason: "needs_reauth",
    });
    const me = await (
      await call("/api/me", { cookie })
    ).json<{ account: { status: string } }>();
    expect(me.account.status).toBe("needs_reauth");

    const before = fake.requests.length;
    await deliverMany(conn, ["u2"]);
    await drain();
    expect((await row(conn.id, "u2"))?.status).toBe("parked");
    expect(fake.requests).toHaveLength(before);

    await install(fake);
    await drain();
    expect((await row(conn.id, "u1"))?.status).toBe("done");
    expect((await row(conn.id, "u2"))?.status).toBe("done");
  });
});

describe("the plan lapsed (401 even with a fresh token)", () => {
  it("one refresh, then parked as no_access; done after the plan is back and the creator signs in", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.planLapsed = true;
    await deliverMany(conn, ["pl1"]);
    await drain();
    expect(fake.refreshCalls).toBe(1);
    expect(await accountStatus(accountId)).toBe("no_access");
    expect(await row(conn.id, "pl1")).toMatchObject({
      status: "parked",
      reason: "no_access",
    });

    fake.planLapsed = false;
    await install(fake);
    await drain();
    expect((await row(conn.id, "pl1"))?.status).toBe("done");
  });
});

describe("a refresh that fails for another reason", () => {
  it("invalid_client (our own misconfiguration) is retried, not a reason to make the creator sign in", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.expireAllAccessTokens();
    fake.fail("POST /v4/oauth/token", 1, 401, "invalid_client");
    await deliverMany(conn, ["ic1"]);
    const run = await drain();
    expect(run.retried).toHaveLength(1);
    expect(await accountStatus(accountId)).toBe("active");
    await runQueue(
      run.retried.map((r) => r.job),
      2,
    );
    expect((await row(conn.id, "ic1"))?.status).toBe("done");
  });
});

describe("tokens at rest", () => {
  it("are encrypted: no token appears in the Durable Object's storage", async () => {
    const { fake, accountId } = await setupMapped();
    const stored = await runInDurableObject(tokens(accountId), (_o, state) =>
      state.storage.get<string>("tokens"),
    );
    expect(stored).toBeTruthy();
    for (const token of [
      ...fake.accessTokens.keys(),
      ...fake.refreshTokens.keys(),
    ])
      expect(stored).not.toContain(token);
  });

  it("copied to another account's object, they do not decrypt", async () => {
    const { accountId } = await setupMapped();
    const sealed = await runInDurableObject(tokens(accountId), (_o, state) =>
      state.storage.get<string>("tokens"),
    );
    const other = tokens(accountId + 1);
    await runInDurableObject(other, (_o, state) =>
      state.storage.put("tokens", sealed),
    );
    const outcome = await other.accessToken().then(
      () => "decrypted",
      () => "refused",
    );
    expect(outcome).toBe("refused");
  });
});
