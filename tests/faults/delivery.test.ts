/**
 * Faults on the receive side: F1 duplicates, F2 edits, F11 malformed
 * payloads, F12 bad signatures, F17 lost alarm, F19 D1 failure.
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
import { claimDue, finishRow } from "../../src/core/db";
import { now, testControls } from "../../src/core/runtime";
import {
  K,
  ORIGIN,
  call,
  deliver,
  drain,
  row,
  rows,
  setupMapped,
  stub,
  submission,
  tallySign,
} from "../helpers/app";

const count = async (sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n ?? 0;

describe("F1: the same Tally delivery 3 times, 2 of them in parallel", () => {
  it("stores one row, writes to Kit once per step, logs 2 duplicates", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    const raw = submission({ submissionId: "dup1", email: "dup@example.com" });
    const [a, b] = await Promise.all([
      deliver(conn.id, conn.secret, raw),
      deliver(conn.id, conn.secret, raw),
    ]);
    const c = await deliver(conn.id, conn.secret, raw);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM inbox WHERE connection_id = ?",
        conn.id,
      ),
    ).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM events WHERE kind = 'duplicate_delivery' AND connection_id = ?",
        conn.id,
      ),
    ).toBe(2);

    await drain(accountId);
    expect((await row(conn.id, "dup1"))?.status).toBe("done");
    expect(
      fake.apiCalls((r) => r.method === "POST" && r.path === "/v4/subscribers"),
    ).toHaveLength(1);
    for (const tag of [
      seeds.tagSwimming,
      seeds.tagSkiing,
      seeds.tagNewsletter,
    ]) {
      expect(
        fake.apiCalls((r) => r.path.startsWith(`/v4/tags/${tag}/`)),
      ).toHaveLength(1);
    }
    // A Tally retry after we finished: still a no-op.
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    await drain(accountId);
    expect(
      fake.apiCalls((r) => r.method === "POST" && r.path === "/v4/subscribers"),
    ).toHaveLength(1);
  });

  it("a retry with a new eventId (but the same answers) is still a duplicate", async () => {
    const { conn } = await setupMapped();
    const first = submission({ submissionId: "dup2", eventId: "e-1" });
    const second = JSON.stringify({ ...JSON.parse(first), eventId: "e-2" });
    await deliver(conn.id, conn.secret, first);
    await deliver(conn.id, conn.secret, second);
    expect((await row(conn.id, "dup2"))?.content_version).toBe(1);
  });
});

describe("F2: same submissionId, new content (an edit)", () => {
  it("re-applies fields, keeps tags single, bumps content_version", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({
        submissionId: "edit1",
        email: "edit@example.com",
        text: "Before",
      }),
    );
    await drain(accountId);
    await deliver(
      conn.id,
      conn.secret,
      submission({
        submissionId: "edit1",
        email: "edit@example.com",
        text: "After",
      }),
    );
    const r = await row(conn.id, "edit1");
    expect(r?.status).toBe("pending");
    expect(r?.content_version).toBe(2);
    await drain(accountId);
    expect((await row(conn.id, "edit1"))?.status).toBe("done");
    const sub = fake.subscriberByEmail("edit@example.com")!;
    expect(sub.fields.bio).toBe("After");
    expect(
      fake.tagsOf(sub.id).filter((t) => t === seeds.tagSwimming),
    ).toHaveLength(1);
  });

  it("an edit arriving while the row is leased is not lost: the stale finish is refused", async () => {
    const { conn, accountId } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "edit2", text: "v1" }),
    );
    const [leased] = await claimDue(
      env.DB,
      accountId,
      now(),
      now() + 120_000,
      "lease-x",
      5,
    );
    expect(leased?.submission_id).toBe("edit2");
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "edit2", text: "v2" }),
    );
    const finished = await finishRow(env.DB, leased!, {
      status: "done",
      at: now(),
    });
    expect(finished).toBe(false);
    expect((await row(conn.id, "edit2"))?.status).toBe("pending");
  });
});

describe("F11: malformed payloads", () => {
  it("garbage is rejected with 400 and stores nothing", async () => {
    const { conn } = await setupMapped();
    for (const raw of [
      "not json",
      "{}",
      JSON.stringify({ eventType: "FORM_RESPONSE" }),
      JSON.stringify({
        eventType: "FORM_RESPONSE",
        data: { submissionId: "x" },
      }),
    ]) {
      expect((await deliver(conn.id, conn.secret, raw)).status).toBe(400);
    }
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM inbox WHERE connection_id = ?",
        conn.id,
      ),
    ).toBe(0);
  });

  it("a body over 256 KB gets 413", async () => {
    const { conn } = await setupMapped();
    const big = submission({
      edit: (b) =>
        ((b.data as { pad?: string }).pad = "x".repeat(2 * 1024 * 1024)),
    });
    const res = await call(`/hooks/tally/${conn.id}`, {
      method: "POST",
      body: big,
      headers: {
        "Content-Type": "application/json",
        "Tally-Signature": await tallySign(conn.secret, big),
      },
    });
    expect(res.status).toBe(413);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM inbox WHERE connection_id = ?",
        conn.id,
      ),
    ).toBe(0);
  });

  it("no email in the answers: stored, then failed (Permanent) with no Kit call", async () => {
    const { fake, conn, accountId } = await setupMapped();
    expect(
      (
        await deliver(
          conn.id,
          conn.secret,
          submission({ submissionId: "noemail", email: null }),
        )
      ).status,
    ).toBe(200);
    await drain(accountId);
    const r = await row(conn.id, "noemail");
    expect(r?.status).toBe("failed");
    expect(r?.park_reason).toBe("missing_email");
    expect(fake.apiCalls()).toHaveLength(
      fake
        .apiCalls()
        .filter(
          (c) =>
            c.path.startsWith("/v4/tags?") ||
            c.path.startsWith("/v4/custom_fields?") ||
            c.path.startsWith("/v4/sequences?") ||
            c.path.startsWith("/v4/forms?") ||
            c.path === "/v4/account" ||
            c.path === "/v4/webhook_endpoints",
        ).length,
    );
  });

  it("an unknown connection id gets 404", async () => {
    await setupMapped();
    expect((await deliver("nosuchconnection", "x", submission())).status).toBe(
      404,
    );
  });
});

describe("F12: bad or missing signature", () => {
  it("401 and no inbox row", async () => {
    const { conn } = await setupMapped();
    const raw = submission({ submissionId: "sig1" });
    expect((await deliver(conn.id, "wrong-secret", raw)).status).toBe(401);
    expect((await deliver(conn.id, null, raw)).status).toBe(401);
    expect(await row(conn.id, "sig1")).toBeNull();
  });
});

describe("F17: the Durable Object alarm is lost between insert and processing", () => {
  it("the 1-minute cron sweeper picks the row up within 2 minutes", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "lost1", email: "lost@example.com" }),
    );
    await runInDurableObject(stub(accountId), async (_i, state) =>
      state.storage.deleteAlarm(),
    );
    expect(await runDurableObjectAlarm(stub(accountId))).toBe(false);
    expect((await row(conn.id, "lost1"))?.status).toBe("pending");

    testControls.advance(60_000);
    const ctx = createExecutionContext();
    await worker.scheduled(
      createScheduledController({
        scheduledTime: new Date(now()),
        cron: "* * * * *",
      }),
      env,
    );
    await waitOnExecutionContext(ctx);
    await drain(accountId);
    const r = await env.DB.prepare(
      "SELECT status, done_at - received_at AS latency FROM inbox WHERE submission_id = 'lost1'",
    ).first<{ status: string; latency: number }>();
    expect(r?.status).toBe("done");
    expect(r!.latency).toBeLessThanOrEqual(120_000);
    expect(fake.subscriberByEmail("lost@example.com")).toBeTruthy();
  });
});

describe("F19: D1 write fails on receive", () => {
  it("answers 500 so Tally retries, and nothing is half-written", async () => {
    const { conn } = await setupMapped();
    const failingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare")
          return (sql: string) => {
            if (/INSERT INTO inbox/.test(sql))
              throw new Error("D1_ERROR: simulated outage");
            return target.prepare(sql);
          };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const raw = submission({ submissionId: "d1down" });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/hooks/tally/${conn.id}`, {
        method: "POST",
        body: raw,
        headers: {
          "Content-Type": "application/json",
          "Tally-Signature": await tallySign(conn.secret, raw),
        },
      }),
      { ...env, DB: failingDb } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(500);
    expect(await row(conn.id, "d1down")).toBeNull();
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM events WHERE submission_id = 'd1down'",
      ),
    ).toBe(0);
    // Tally's retry after the outage is accepted normally.
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    expect(
      (
        await rows(
          (await env.DB.prepare(
            "SELECT account_id FROM connections WHERE id = ?",
          )
            .bind(conn.id)
            .first<{ account_id: number }>())!.account_id,
        )
      ).length,
    ).toBe(1);
    void K;
  });
});
