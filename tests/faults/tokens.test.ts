/**
 * Token faults: F7 expiry mid-batch, concurrent refresh, F8 lost refresh
 * response, F9 revoked install, F10 plan lapsed.
 */
import { env } from "cloudflare:workers";
import {
  createScheduledController,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { PLAN_RECHECK_MS } from "../../src/core/retry";
import { now, testControls } from "../../src/core/runtime";
import {
  accountStatus,
  call,
  deliver,
  drain,
  install,
  row,
  rows,
  setupMapped,
  stub,
  submission,
} from "../helpers/app";

const cron = () =>
  worker.scheduled(
    createScheduledController({
      scheduledTime: new Date(now()),
      cron: "* * * * *",
    }),
    env,
  );

describe("F7: access token expires mid-batch with 5 rows in flight", () => {
  it("Kit says 401: exactly one refresh, all 5 rows done", async () => {
    const { fake, conn, accountId } = await setupMapped();
    for (let i = 0; i < 5; i++)
      await deliver(
        conn.id,
        conn.secret,
        submission({ submissionId: `e${i}`, email: `e${i}@example.com` }),
      );
    fake.expireAllAccessTokens();
    await drain(accountId);
    expect(fake.refreshCalls).toBe(1);
    expect((await rows(accountId)).map((r) => r.status)).toEqual(
      Array(5).fill("done"),
    );
  });

  it("our stored expiry passed: refreshed before the call, still exactly once", async () => {
    const { fake, conn, accountId } = await setupMapped();
    for (let i = 0; i < 5; i++)
      await deliver(
        conn.id,
        conn.secret,
        submission({ submissionId: `p${i}`, email: `p${i}@example.com` }),
      );
    expect(await stub(accountId).expireAccessToken()).toBe(true);
    await drain(accountId);
    expect(fake.refreshCalls).toBe(1);
    expect(fake.apiCalls((c) => c.status === 401)).toHaveLength(0);
    expect((await rows(accountId)).every((r) => r.status === "done")).toBe(
      true,
    );
  });
});

describe("concurrent refresh: many callers inside one Durable Object at once", () => {
  it("one refresh; nobody reuses the single-use refresh token", async () => {
    const { fake, conn, accountId } = await setupMapped();
    for (let i = 0; i < 3; i++)
      await deliver(
        conn.id,
        conn.secret,
        submission({ submissionId: `cc${i}`, email: `cc${i}@example.com` }),
      );
    fake.expireAllAccessTokens();
    const s = stub(accountId);
    // The settings page listing resources and the alarm processing rows, all at once.
    const results = await Promise.allSettled([
      s.listResources(),
      s.listResources(),
      s.listResources(),
      runDurableObjectAlarm(s),
      s.listResources(),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(fake.refreshCalls).toBe(1);
    expect(
      fake.requests.filter(
        (r) => r.path === "/v4/oauth/token" && r.status === 400,
      ),
    ).toHaveLength(0);
    expect(await accountStatus(accountId)).toBe("active");
  });
});

describe("a late 401 for a token that was already replaced", () => {
  it("does not refresh a second time", async () => {
    const { fake, accountId } = await setupMapped();
    fake.expireAllAccessTokens();
    // One of the two first calls answers its 401 slowly (still inside the
    // 300 ms test timeout), so it lands after the other one has refreshed.
    fake.applyThenHang("GET /v4/tags", 1, 100);
    const s = stub(accountId);
    await Promise.all([s.listResources(), s.listResources()]);
    expect(fake.refreshCalls).toBe(1);
  });
});

describe("F8: the refresh response is lost after Kit rotated the pair", () => {
  it("account needs_reauth, rows parked (never failed), all done after re-auth", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.loseNextRefresh();
    fake.expireAllAccessTokens();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "l1", email: "l1@example.com" }),
    );
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "l2", email: "l2@example.com" }),
    );
    // Row l1: refresh response lost (network error). Row l2, same run: the
    // only refresh token we hold was already rotated, so Kit says invalid_grant.
    await drain(accountId);
    expect(fake.refreshCalls).toBe(2);
    expect(await accountStatus(accountId)).toBe("needs_reauth");
    expect(
      (await rows(accountId)).map((r) => [r.status, r.park_reason]),
    ).toEqual([
      ["parked", "needs_reauth"],
      ["parked", "needs_reauth"],
    ]);

    await install(fake); // the creator signs in again
    await drain(accountId);
    expect((await rows(accountId)).map((r) => r.status)).toEqual([
      "done",
      "done",
    ]);
    expect(await accountStatus(accountId)).toBe("active");
  });
});

describe("F9: the creator uninstalled the app in Kit (tokens revoked)", () => {
  it("needs_reauth, parked, shown on the settings API and /status.json; done after re-install", async () => {
    const { fake, conn, accountId, cookie } = await setupMapped();
    fake.revokeEverything();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "u1", email: "u1@example.com" }),
    );
    await drain(accountId);
    expect(await row(conn.id, "u1")).toMatchObject({
      status: "parked",
      park_reason: "needs_reauth",
    });
    const me = (await (await call("/api/me", { cookie })).json()) as {
      account: { status: string };
    };
    expect(me.account.status).toBe("needs_reauth");
    const status = (await (await call("/status.json")).json()) as {
      parked_by_reason: Record<string, number>;
    };
    expect(status.parked_by_reason.needs_reauth).toBeGreaterThanOrEqual(1);

    // A new submission while uninstalled is stored and parked, not lost.
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "u2", email: "u2@example.com" }),
    );
    await drain(accountId);
    expect((await row(conn.id, "u2"))?.status).toBe("parked");

    await install(fake);
    await drain(accountId);
    expect((await row(conn.id, "u1"))?.status).toBe("done");
    expect((await row(conn.id, "u2"))?.status).toBe("done");
  });
});

describe("F10: the plan lapsed (401 even with a fresh token)", () => {
  it("plan_lapsed, parked, re-checked every 6 h, done when the plan is back", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.planLapsed = true;
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "pl1", email: "pl@example.com" }),
    );
    await drain(accountId);
    expect(await accountStatus(accountId)).toBe("plan_lapsed");
    expect(await row(conn.id, "pl1")).toMatchObject({
      status: "parked",
      park_reason: "plan_lapsed",
    });
    expect(fake.refreshCalls).toBe(1); // tried a fresh token once, then stopped

    const callsBefore = fake.apiCalls().length;
    testControls.advance(60 * 60_000);
    await cron(); // not due yet
    expect(fake.apiCalls().length).toBe(callsBefore);

    testControls.advance(PLAN_RECHECK_MS);
    await cron(); // still lapsed: rescheduled
    expect(await accountStatus(accountId)).toBe("plan_lapsed");

    fake.planLapsed = false;
    testControls.advance(PLAN_RECHECK_MS + 1);
    await cron();
    expect(await accountStatus(accountId)).toBe("active");
    await drain(accountId);
    expect((await row(conn.id, "pl1"))?.status).toBe("done");
  });
});

describe("tokens at rest", () => {
  it("a token blob copied to another account's object does not decrypt", async () => {
    const { accountId } = await setupMapped();
    const sealed = await runInDurableObject(stub(accountId), (_i, state) =>
      state.storage.get<string>("tokens"),
    );
    const other = stub(accountId + 1);
    await other.enqueue(accountId + 1);
    await runInDurableObject(other, (_i, state) =>
      state.storage.put("tokens", sealed),
    );
    await expect(
      runInDurableObject(other, (instance) =>
        (
          instance as unknown as { loadTokens(): Promise<unknown> }
        ).loadTokens(),
      ),
    ).rejects.toThrow();
  });
});
