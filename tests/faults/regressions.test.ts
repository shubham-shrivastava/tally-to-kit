/**
 * Regressions for problems an independent review found: each test failed (or
 * a deliberate one-line break of the code survived) before its fix.
 */
import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createScheduledController,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { claimDue } from "../../src/core/db";
import { now, testControls } from "../../src/core/runtime";
import {
  ORIGIN,
  accountStatus,
  call,
  defaultMapping,
  deliver,
  drain,
  install,
  newFakeKit,
  row,
  rows,
  saveMapping,
  setupMapped,
  stub,
  submission,
  tallySign,
} from "../helpers/app";

const cron = () =>
  worker.scheduled(
    createScheduledController({
      scheduledTime: new Date(now()),
      cron: "* * * * *",
    }),
    env,
  );

describe("one bad row never blocks its batch", () => {
  it("an undecryptable payload is retried on its own schedule; the other rows finish", async () => {
    const { conn, accountId } = await setupMapped();
    for (const id of ["ok1", "bad", "ok2"])
      await deliver(
        conn.id,
        conn.secret,
        submission({ submissionId: id, email: `${id}@example.com` }),
      );
    await env.DB.prepare(
      "UPDATE inbox SET payload_enc = 'AAAA.AAAA' WHERE submission_id = 'bad'",
    ).run();
    await drain(accountId);
    expect((await row(conn.id, "ok1"))?.status).toBe("done");
    expect((await row(conn.id, "ok2"))?.status).toBe("done");
    expect(await row(conn.id, "bad")).toMatchObject({
      status: "pending",
      attempts: 1,
      last_error_class: "Retryable",
    });
  });
});

describe("the 429 pause", () => {
  it("a slow 200 that lands after a 429 does not cancel the pause", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "p1" }));
    fake.applyThenHang("GET /v4/tags", 1, 150); // in flight while the 429 happens
    fake.fail("POST /v4/subscribers", 1, 429);
    const s = stub(accountId);
    const seen = fake.requests.length;
    await Promise.all([
      s.listResources().catch(() => null),
      runDurableObjectAlarm(s),
    ]);
    const pause = await runInDurableObject(s, (_i, state) =>
      state.storage.get<{ until: number }>("pause"),
    );
    expect(pause!.until).toBeGreaterThan(now());
    const later = fake.requests
      .slice(seen)
      .filter((c) => /custom_fields|sequences|forms/.test(c.path));
    expect(later).toHaveLength(0);
  });

  it("after a success the next 429 waits 60 s again, not the doubled wait", async () => {
    testControls.setRandom(() => 0);
    const { fake, conn, accountId } = await setupMapped();
    fake.fail("POST /v4/subscribers", 1, 429);
    await deliver(conn.id, conn.secret, submission({ submissionId: "r1" }));
    await drain(accountId);
    testControls.advance(61_000);
    await drain(accountId);
    expect((await row(conn.id, "r1"))?.status).toBe("done");
    fake.fail("POST /v4/subscribers", 1, 429);
    await deliver(conn.id, conn.secret, submission({ submissionId: "r2" }));
    const before = now();
    await drain(accountId);
    const pause = await runInDurableObject(stub(accountId), (_i, state) =>
      state.storage.get<{ until: number; consecutive429s: number }>("pause"),
    );
    expect(pause!.consecutive429s).toBe(1);
    expect(pause!.until - before).toBeLessThan(61_000);
  });
});

describe("a row parked for days gets a fresh retry budget when it is unparked", () => {
  it("one 503 after a 73 h park is retried, not failed", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    fake.deleteTag(seeds.tagSkiing);
    await deliver(conn.id, conn.secret, submission({ submissionId: "long1" }));
    await drain(accountId);
    expect((await row(conn.id, "long1"))?.status).toBe("parked");
    testControls.advance(73 * 3600_000);
    fake.tags.set(seeds.tagSkiing, "skiing");
    const { cookie: fresh } = await install(fake); // the 12 h session expired meanwhile
    expect(
      (await saveMapping(fresh, conn.id, defaultMapping(seeds))).status,
    ).toBe(200);
    fake.fail("POST /v4/subscribers", 1, 503);
    await drain(accountId);
    expect(await row(conn.id, "long1")).toMatchObject({
      status: "pending",
      attempts: 1,
    });
  });
});

describe("refresh races and refresh errors", () => {
  it("a disconnect while a refresh is in flight is not undone by the refresh", async () => {
    const { fake, accountId } = await setupMapped();
    fake.expireAllAccessTokens();
    fake.applyThenHang("POST /v4/oauth/token", 1, 100);
    const s = stub(accountId);
    await Promise.all([
      s.listResources().catch(() => null),
      new Promise((r) => setTimeout(r, 20)).then(() => s.disconnect(null)),
    ]);
    const stored = await runInDurableObject(s, (_i, state) =>
      state.storage.get("tokens"),
    );
    expect(stored).toBeUndefined();
  });

  it("invalid_client on refresh (our misconfiguration) backs off instead of forcing every creator to re-auth", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.expireAllAccessTokens();
    fake.fail("POST /v4/oauth/token", 1, 401, "invalid_client");
    await deliver(conn.id, conn.secret, submission({ submissionId: "ic1" }));
    await drain(accountId);
    expect(await accountStatus(accountId)).toBe("active");
    expect(await row(conn.id, "ic1")).toMatchObject({
      status: "pending",
      last_error_class: "Retryable",
    });
  });
});

describe("routes", () => {
  it("only app.kit.com over https is an allowed redirect", async () => {
    for (const evil of [
      "https://app.kit.com.evil.example.com/",
      "https://evilkit.com/apps",
      "http://app.kit.com/apps",
      "javascript:alert(1)",
    ]) {
      const { location } = await install(newFakeKit(), evil);
      expect(location).toBe("/settings?installed=1");
    }
  });

  it("a write with no Origin header is refused", async () => {
    const { cookie } = await setupMapped();
    const res = await exportsFetch("/api/connections", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    const disconnect = await exportsFetch("/disconnect", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(disconnect.status).toBe(403);
  });

  it("Retry on a row that is already done is refused and writes nothing to Kit", async () => {
    const { fake, conn, accountId, cookie } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "d1" }));
    await drain(accountId);
    const writes = fake.apiCalls().length;
    expect(
      (
        await call(`/api/connections/${conn.id}/inbox/d1/retry`, {
          method: "POST",
          cookie,
        })
      ).status,
    ).toBe(409);
    await drain(accountId);
    expect(fake.apiCalls().length).toBe(writes);
  });

  it("a Kit webhook body without an events array is a 400", async () => {
    const { fake, accountId } = await setupMapped();
    const secret = [...fake.webhookEndpoints.values()][0]!.secret;
    const t = Math.floor(now() / 1000);
    const body = JSON.stringify({ delivery_id: 1, events: "nope" });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(`${t}.${body}`),
      ),
    ).toHex();
    expect(
      (
        await call(`/hooks/kit/${accountId}`, {
          method: "POST",
          body,
          headers: { "X-Kit-Signature": `t=${t},v1=${sig}` },
        })
      ).status,
    ).toBe(400);
  });
});

describe("the cron sweeper", () => {
  it("takes over a row whose lease expired when the object's alarm is gone too", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "orphan", email: "orphan@example.com" }),
    );
    await claimDue(env.DB, accountId, now(), now() + 120_000, "crashed", 5);
    await runInDurableObject(stub(accountId), (_i, state) =>
      state.storage.deleteAlarm(),
    );
    testControls.advance(121_000);
    await cron();
    await drain(accountId);
    expect((await row(conn.id, "orphan"))?.status).toBe("done");
    expect(fake.subscriberByEmail("orphan@example.com")).toBeTruthy();
  });
});

describe("F19 variant: the inbox row lands but the event write fails", () => {
  it("Tally's retry is then a duplicate and the submission is written once", async () => {
    const { fake, conn, accountId } = await setupMapped();
    const failingEvents = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare")
          return (sql: string) => {
            if (/INSERT INTO events/.test(sql))
              throw new Error("D1_ERROR: simulated");
            return target.prepare(sql);
          };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const raw = submission({ submissionId: "half", email: "half@example.com" });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/hooks/tally/${conn.id}`, {
        method: "POST",
        body: raw,
        headers: { "Tally-Signature": await tallySign(conn.secret, raw) },
      }),
      { ...env, DB: failingEvents } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(500);
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    await drain(accountId);
    expect((await rows(accountId)).map((r) => r.status)).toEqual(["done"]);
    expect(fake.apiCalls((c) => c.path === "/v4/subscribers")).toHaveLength(1);
  });
});

async function exportsFetch(
  path: string,
  init: RequestInit,
): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, init),
    env,
    createExecutionContext(),
  );
}
