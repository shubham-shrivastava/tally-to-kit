/**
 * Faults from Kit's side: F4 429 storm, F5 5xx outage, F6 timeout after the
 * write landed, F18 racing processors, plus retry exhaustion, the local
 * request budget and a cancelled subscriber.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { claimDue } from "../../src/core/db";
import { RETRY_GIVE_UP_MS } from "../../src/core/retry";
import { now, testControls } from "../../src/core/runtime";
import type { RequestLogEntry } from "../helpers/fake-kit";
import {
  deliver,
  drain,
  row,
  setupMapped,
  stub,
  submission,
} from "../helpers/app";

const isApi = (r: RequestLogEntry) => !r.path.startsWith("/v4/oauth/");

/** Moves the clock to the row's next attempt and processes; returns false when the row is settled. */
async function stepToNextAttempt(
  connectionId: string,
  submissionId: string,
  accountId: number,
): Promise<boolean> {
  const r = await row(connectionId, submissionId);
  if (!r || r.status !== "pending") return false;
  if (r.next_attempt_at > now())
    testControls.advance(r.next_attempt_at - now());
  await drain(accountId);
  return true;
}

describe("F4: 429 storm, every Kit call answers 429 for 3 minutes", () => {
  it("sends nothing during each pause, backs off 60 s then 2 m, finishes every row after the storm, fails none", async () => {
    testControls.setRandom(() => 0);
    const { fake, conn, accountId } = await setupMapped();
    const stormEnds = now() + 3 * 60_000;
    fake.fail(
      (method, path) => !path.startsWith("/v4/oauth/") && now() < stormEnds,
      1_000_000,
      429,
    );
    const calledBefore = fake.requests.length;
    for (const id of ["s1", "s2", "s3"])
      await deliver(
        conn.id,
        conn.secret,
        submission({ submissionId: id, email: `${id}@example.com` }),
      );

    await drain(accountId);
    const firstStorm = fake.requests.slice(calledBefore).filter(isApi);
    expect(firstStorm).toHaveLength(1); // one call, one 429, then the whole account stops

    // A new submission during the pause must not cut the pause short.
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "s4", email: "s4@example.com" }),
    );
    testControls.advance(30_000);
    await drain(accountId);
    expect(fake.requests.slice(calledBefore).filter(isApi)).toHaveLength(1);

    for (let i = 0; i < 120; i++) {
      testControls.advance(10_000);
      await drain(accountId);
    }
    const calls = fake.requests.slice(calledBefore).filter(isApi);
    const stormCalls = calls.filter((c) => c.status === 429);
    const gaps = stormCalls.slice(1).map((c, i) => c.at - stormCalls[i]!.at);
    expect(stormCalls.length).toBeGreaterThanOrEqual(2);
    expect(gaps[0]).toBeGreaterThanOrEqual(60_000);
    if (gaps[1] !== undefined) expect(gaps[1]).toBeGreaterThanOrEqual(120_000);
    const all = await env.DB.prepare(
      "SELECT status, attempts FROM inbox WHERE connection_id = ?",
    )
      .bind(conn.id)
      .all<{ status: string; attempts: number }>();
    expect(all.results.map((r) => r.status)).toEqual([
      "done",
      "done",
      "done",
      "done",
    ]);
    // 429s are not the row's fault: no attempt counted for them.
    expect(all.results.every((r) => r.attempts === 1)).toBe(true);
  });

  it("our own budget (500 per 60 s) stops calls before Kit has to", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "b1" }));
    await runInDurableObject(stub(accountId), (instance) => {
      (
        instance as unknown as { budget: { windowStart: number; used: number } }
      ).budget = { windowStart: now(), used: 500 };
    });
    const before = fake.apiCalls().length;
    await drain(accountId);
    expect(fake.apiCalls().length).toBe(before);
    expect((await row(conn.id, "b1"))?.status).toBe("pending");
    testControls.advance(61_000);
    await drain(accountId);
    expect((await row(conn.id, "b1"))?.status).toBe("done");
  });
});

describe("F5: Kit 500/503 for 20 minutes", () => {
  it("retries on the 30 s, 2 m, 10 m, 1 h schedule and is done after recovery", async () => {
    testControls.setRandom(() => 0.5); // no jitter
    const { fake, conn, accountId } = await setupMapped();
    const start = now();
    const outageEnds = start + 20 * 60_000;
    fake.fail(
      (method, path) => !path.startsWith("/v4/oauth/") && now() < outageEnds,
      1_000_000,
      503,
    );
    await deliver(conn.id, conn.secret, submission({ submissionId: "o1" }));
    await drain(accountId);
    while (await stepToNextAttempt(conn.id, "o1", accountId));

    const r = await row(conn.id, "o1");
    expect(r?.status).toBe("done");
    expect(r?.attempts).toBe(5);
    const attemptTimes = fake
      .apiCalls((c) => c.method === "POST" && c.path === "/v4/subscribers")
      .map((c) => c.at - start);
    const expected = [0, 30_000, 150_000, 750_000, 4_350_000];
    expect(attemptTimes).toHaveLength(expected.length);
    // Real milliseconds pass between steps, so allow a small drift.
    attemptTimes.forEach((t, i) =>
      expect(Math.abs(t - expected[i]!)).toBeLessThan(1_000),
    );
  });

  it("network errors are retried the same way", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.failNetwork("POST /v4/subscribers", 1);
    await deliver(conn.id, conn.secret, submission({ submissionId: "n1" }));
    await drain(accountId);
    expect((await row(conn.id, "n1"))?.last_error_class).toBe("Retryable");
    while (await stepToNextAttempt(conn.id, "n1", accountId));
    expect((await row(conn.id, "n1"))?.status).toBe("done");
  });

  it("gives up after 72 h of failures and marks the row failed", async () => {
    const { fake, conn, accountId } = await setupMapped();
    fake.fail("POST /v4/subscribers", 1_000_000, 500);
    await deliver(conn.id, conn.secret, submission({ submissionId: "x72" }));
    await drain(accountId);
    while (await stepToNextAttempt(conn.id, "x72", accountId));
    const r = await row(conn.id, "x72");
    expect(r?.status).toBe("failed");
    expect(r?.park_reason).toBe("retry_exhausted");
    const first = fake.apiCalls((c) => c.path === "/v4/subscribers")[0]!.at;
    const last = fake.apiCalls((c) => c.path === "/v4/subscribers").at(-1)!.at;
    expect(last - first).toBeLessThanOrEqual(RETRY_GIVE_UP_MS);
  });
});

describe("F6: the response is lost after Kit applied the write (timeout)", () => {
  it("the retry is a no-op: one subscriber, each tag once", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    fake.applyThenHang(`POST /v4/tags/${seeds.tagSwimming}/`, 1, 1_000);
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "t1", email: "timeout@example.com" }),
    );
    await drain(accountId);
    expect((await row(conn.id, "t1"))?.status).toBe("pending");
    while (await stepToNextAttempt(conn.id, "t1", accountId));
    expect((await row(conn.id, "t1"))?.status).toBe("done");
    const sub = fake.subscriberByEmail("timeout@example.com")!;
    expect(
      [...fake.subscribers.values()].filter(
        (s) => s.email_address === "timeout@example.com",
      ),
    ).toHaveLength(1);
    expect(
      fake.tagsOf(sub.id).filter((t) => t === seeds.tagSwimming),
    ).toHaveLength(1);
    const tagCalls = fake.apiCalls((c) =>
      c.path.startsWith(`/v4/tags/${seeds.tagSwimming}/`),
    );
    expect(tagCalls.map((c) => c.status)).toEqual([-2, 200]); // timed out after applying, then "already tagged"
  });
});

describe("F18: two sweeps and a first attempt race for one row", () => {
  it("the lease lets exactly one processor take it", async () => {
    const { conn, accountId } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "race1" }));
    const claims = await Promise.all(
      [1, 2, 3].map((i) =>
        claimDue(env.DB, accountId, now(), now() + 120_000, `lease-${i}`, 5),
      ),
    );
    expect(claims.map((c) => c.length).sort()).toEqual([0, 0, 1]);
  });

  it("a crashed processor's lease expires and the row is picked up again, written once", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "crash1", email: "crash@example.com" }),
    );
    await claimDue(env.DB, accountId, now(), now() + 120_000, "crashed", 5);
    await drain(accountId);
    expect((await row(conn.id, "crash1"))?.status).toBe("leased");
    testControls.advance(121_000);
    await drain(accountId);
    expect((await row(conn.id, "crash1"))?.status).toBe("done");
    expect(fake.apiCalls((c) => c.path === "/v4/subscribers")).toHaveLength(1);
  });
});

describe("open decision D15: a person who unsubscribed submits again", () => {
  it("is recorded as subscriber_cancelled and done, not failed", async () => {
    const { fake, conn, accountId } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "c1", email: "gone@example.com" }),
    );
    await drain(accountId);
    fake.subscriberByEmail("gone@example.com")!.state = "cancelled";
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "c2", email: "gone@example.com" }),
    );
    await drain(accountId);
    expect(await row(conn.id, "c2")).toMatchObject({
      status: "done",
      outcome: "subscriber_cancelled",
    });
  });
});
