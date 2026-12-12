/**
 * Faults on the receiving side: duplicates and edits (dedupe), malformed
 * bodies, bad signatures, and D1 or the queue failing while Tally waits.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import {
  call,
  deliver,
  drain,
  queue,
  row,
  rows,
  runQueue,
  setupMapped,
  testEnv,
} from "../helpers/app";
import { submission, tallySign } from "../helpers/payloads";

describe("the same Tally delivery 3 times, 2 of them in parallel", () => {
  it("stores one row and writes to Kit once per step", async () => {
    const { fake, conn } = await setupMapped();
    const raw = submission({ submissionId: "dup1", email: "dup@example.com" });
    const first = await Promise.all([
      deliver(conn.id, conn.secret, raw),
      deliver(conn.id, conn.secret, raw),
    ]);
    const third = await deliver(conn.id, conn.secret, raw);
    expect([...first, third].map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await rows(conn.id)).toHaveLength(1);

    // Each delivery queued a message (the row was still pending), but the
    // consumer writes once and skips the rest.
    await drain();
    expect((await row(conn.id, "dup1"))?.status).toBe("done");
    const upserts = fake.apiCalls((c) => c.path === "/v4/subscribers");
    expect(upserts).toHaveLength(1);
    expect(fake.apiCalls((c) => c.path.startsWith("/v4/bulk/"))).toHaveLength(
      1,
    );

    // A Tally retry after delivery: nothing is queued, nothing is written.
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    expect(queue.sent).toHaveLength(0);
  });

  it("a resend with a new eventId but the same answers is still a duplicate", async () => {
    const { conn } = await setupMapped();
    const first = submission({ submissionId: "dup2", eventId: "e-1" });
    await deliver(conn.id, conn.secret, first);
    await drain();
    const again = JSON.stringify({ ...JSON.parse(first), eventId: "e-2" });
    expect(await (await deliver(conn.id, conn.secret, again)).text()).toBe(
      "OK (duplicate)",
    );
    expect(queue.sent).toHaveLength(0);
  });
});

describe("same submission, new answers (an edit)", () => {
  it("is delivered again with the new answers; tags are not doubled", async () => {
    const { fake, conn, seeds } = await setupMapped();
    const edit = (text: string) =>
      submission({ submissionId: "ed1", email: "ed@example.com", text });
    await deliver(conn.id, conn.secret, edit("Before"));
    await drain();
    await deliver(conn.id, conn.secret, edit("After"));
    expect((await row(conn.id, "ed1"))?.status).toBe("pending");
    await drain();
    const sub = fake.subscriberByEmail("ed@example.com")!;
    expect(sub.fields.bio).toBe("After");
    expect(fake.tagsOf(sub.id).filter((t) => t === seeds.tagSwimming)).toEqual([
      seeds.tagSwimming,
    ]);
  });

  it("a message for answers that were since edited writes nothing to Kit", async () => {
    const { fake, conn } = await setupMapped();
    const edit = (text: string) =>
      submission({ submissionId: "ed3", email: "ed3@example.com", text });
    await deliver(conn.id, conn.secret, edit("v1"));
    await deliver(conn.id, conn.secret, edit("v2"));
    const [oldJob, newJob] = queue.sent;
    const before = fake.apiCalls().length;
    await runQueue([oldJob!]);
    expect(fake.apiCalls()).toHaveLength(before);
    await runQueue([newJob!]);
    expect(fake.subscriberByEmail("ed3@example.com")!.fields.bio).toBe("v2");
  });

  it("an edit that arrives while the old answers are being delivered is not lost", async () => {
    const { fake, conn } = await setupMapped();
    const edit = (text: string) =>
      submission({ submissionId: "ed2", email: "ed2@example.com", text });
    await deliver(conn.id, conn.secret, edit("v1"));
    fake.applyThenHang("POST /v4/bulk/", 1, 300); // keeps the first delivery busy
    const delivering = drain();
    while (!fake.requests.some((r) => r.path.startsWith("/v4/bulk/")))
      await new Promise((r) => setTimeout(r, 10));
    await deliver(conn.id, conn.secret, edit("v2"));
    await delivering;
    // The first delivery finished, but must not mark the edited row done.
    expect((await row(conn.id, "ed2"))?.status).toBe("pending");
    await drain();
    expect((await row(conn.id, "ed2"))?.status).toBe("done");
    expect(fake.subscriberByEmail("ed2@example.com")!.fields.bio).toBe("v2");
  });
});

describe("malformed deliveries", () => {
  it("a body that is not a Tally form response gets 400 and stores nothing", async () => {
    const { conn } = await setupMapped();
    for (const raw of ["not json", "{}", '{"eventType":"FORM_RESPONSE"}'])
      expect((await deliver(conn.id, conn.secret, raw)).status).toBe(400);
    expect(await rows(conn.id)).toHaveLength(0);
  });

  it("a body over 256 KB gets 413", async () => {
    const { conn } = await setupMapped();
    const big = submission({
      edit: (b) => ((b.data as { pad?: string }).pad = "x".repeat(300_000)),
    });
    expect((await deliver(conn.id, conn.secret, big)).status).toBe(413);
    expect(await rows(conn.id)).toHaveLength(0);
  });

  it("no email in the answers: failed, and nothing is written to Kit", async () => {
    const { fake, conn } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "noemail", email: null }),
    );
    const before = fake.apiCalls().length;
    await drain();
    expect(await row(conn.id, "noemail")).toMatchObject({
      status: "failed",
      reason: "missing_email",
    });
    expect(fake.apiCalls()).toHaveLength(before);
  });

  it("an unknown connection id gets 404", async () => {
    expect((await deliver("nosuchconnection", "x", submission())).status).toBe(
      404,
    );
  });
});

describe("bad or missing signature", () => {
  it("401, nothing stored, nothing queued", async () => {
    const { conn } = await setupMapped();
    const raw = submission({ submissionId: "sig1" });
    expect((await deliver(conn.id, "wrong-secret", raw)).status).toBe(401);
    expect((await deliver(conn.id, null, raw)).status).toBe(401);
    expect(await row(conn.id, "sig1")).toBeNull();
    expect(queue.sent).toHaveLength(0);
  });
});

describe("D1 or the queue fails while Tally waits", () => {
  it("D1 down: 500 so Tally retries, and nothing is half-written", async () => {
    const { conn } = await setupMapped();
    const failingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return () => Promise.reject(new Error("D1 down"));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const raw = submission({ submissionId: "d1down" });
    const downEnv = { ...testEnv, DB: failingDb } as Env;
    expect((await deliver(conn.id, conn.secret, raw, downEnv)).status).toBe(
      500,
    );
    expect(await row(conn.id, "d1down")).toBeNull();
    expect(queue.sent).toHaveLength(0);
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    expect(queue.sent).toHaveLength(1);
  });

  it("queue down: 500, and Tally's retry of the same answers queues it", async () => {
    const { fake, conn } = await setupMapped();
    const raw = submission({ submissionId: "qdown", email: "q@example.com" });
    queue.failures = 1;
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(500);
    expect((await row(conn.id, "qdown"))?.status).toBe("pending");
    expect(queue.sent).toHaveLength(0);
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    await drain();
    expect((await row(conn.id, "qdown"))?.status).toBe("done");
    expect(fake.subscriberByEmail("q@example.com")).toBeTruthy();
  });
});

describe("the signature is checked on the raw body", () => {
  it("re-serialising the JSON breaks the signature", async () => {
    const { conn } = await setupMapped();
    const raw = submission({ submissionId: "raw1" });
    const pretty = JSON.stringify(JSON.parse(raw), null, 2);
    const res = await call(`/hooks/tally/${conn.id}`, {
      method: "POST",
      body: pretty,
      headers: { "Tally-Signature": await tallySign(conn.secret, raw) },
    });
    expect(res.status).toBe(401);
  });
});
