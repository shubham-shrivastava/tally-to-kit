/**
 * Faults on Kit's side: 429, 5xx, timeouts and lost answers, retries running
 * out, and one bad submission in a batch.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { retryDelaySeconds } from "../../src/deliver";
import {
  deliver,
  drain,
  drainWithRetries,
  queue,
  row,
  runQueue,
  setupMapped,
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

describe("Kit answers 429", () => {
  it("stops calling Kit for the rest of the batch and queues all of it again, 60 s later", async () => {
    const { fake, conn } = await setupMapped();
    await deliverMany(conn, ["r1", "r2", "r3"]);
    fake.fail("POST /v4/subscribers", 1, 429);
    const before = fake.apiCalls().length;
    const run = await drain();
    expect(fake.apiCalls().length - before).toBe(1); // one call, one 429, then nothing
    expect(run.retried).toEqual([]);
    expect(queue.sent.map((j) => j.submissionId)).toEqual(["r1", "r2", "r3"]);
    expect(queue.delays).toEqual([60, 60, 60]);

    await drain();
    for (const id of ["r1", "r2", "r3"])
      expect((await row(conn.id, id))?.status).toBe("done");
  });

  it("submissions already delivered in that batch stay delivered", async () => {
    const { fake, conn } = await setupMapped();
    await deliverMany(conn, ["a1", "a2"]);
    fake.fail(
      (m, p) =>
        m === "POST" && p === "/v4/subscribers" && fake.subscribers.size > 0,
      1,
      429,
    );
    await drain();
    expect((await row(conn.id, "a1"))?.status).toBe("done");
    expect(queue.sent.map((j) => j.submissionId)).toEqual(["a2"]);
  });

  it("a 429 does not use up a submission's retries, even on its last one", async () => {
    const { fake, conn } = await setupMapped();
    await deliverMany(conn, ["last"]);
    const jobs = queue.sent.splice(0);
    fake.fail("POST /v4/subscribers", 1, 429);
    const run = await runQueue(jobs, 11); // a retry here would go to the failed queue
    expect(run.retried).toEqual([]);
    expect(queue.sent).toEqual(jobs); // a fresh message, with a fresh retry count
  });
});

describe("Kit answers 500 or 503, or does not answer", () => {
  it("retries after 1 min, 2, 4, ... up to 4 h, and is done once Kit is back", async () => {
    const { fake, conn } = await setupMapped();
    fake.fail("POST /v4/subscribers", 3, 503);
    await deliverMany(conn, ["o1"]);
    const runs = await drainWithRetries();
    expect(runs.map((r) => r.retried[0]?.delaySeconds)).toEqual([
      60,
      120,
      240,
      undefined,
    ]);
    expect((await row(conn.id, "o1"))?.status).toBe("done");
  });

  it("the whole retry schedule fits inside the 24 h a Free-plan queue keeps a message", () => {
    const delays = Array.from({ length: 10 }, (_, i) =>
      retryDelaySeconds(i + 1),
    );
    expect(delays).toEqual([
      60, 120, 240, 480, 960, 1920, 3840, 7680, 14400, 14400,
    ]);
    expect(delays.reduce((a, b) => a + b, 0)).toBeLessThan(13 * 3600);
  });

  it("a network error is retried the same way", async () => {
    const { fake, conn } = await setupMapped();
    fake.failNetwork("POST /v4/subscribers", 1);
    await deliverMany(conn, ["n1"]);
    const runs = await drainWithRetries();
    expect(runs[0]!.retried[0]?.delaySeconds).toBe(60);
    expect((await row(conn.id, "n1"))?.status).toBe("done");
  });

  it("after every retry, the failed queue marks the submission failed", async () => {
    const { fake, conn } = await setupMapped();
    fake.fail("POST /v4/subscribers", 1_000, 500);
    await deliverMany(conn, ["x1"]);
    const [job] = queue.sent;
    const runs = await drainWithRetries(10);
    expect(runs).toHaveLength(11);
    expect(runs.at(-1)!.retried).toHaveLength(1); // Queues now moves it to the failed queue
    const failed = await runQueue([job!], 1, "tally-to-kit-failed");
    expect(failed.acked).toEqual(["m0"]);
    expect(await row(conn.id, "x1")).toMatchObject({
      status: "failed",
      reason: "gave up after 10 retries",
    });
  });

  it("the failed queue never fails newer answers that are still being delivered", async () => {
    const { conn } = await setupMapped();
    await deliverMany(conn, ["ed"]);
    const [oldJob] = queue.sent;
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "ed", email: "ed@example.com", text: "new" }),
    );
    await runQueue([oldJob!], 1, "tally-to-kit-failed");
    expect((await row(conn.id, "ed"))?.status).toBe("pending");
  });

  it("the failed queue never touches a submission that was delivered meanwhile", async () => {
    const { conn } = await setupMapped();
    await deliverMany(conn, ["ok1"]);
    const [job] = queue.sent;
    await drain();
    await runQueue([job!], 1, "tally-to-kit-failed");
    expect((await row(conn.id, "ok1"))?.status).toBe("done");
  });
});

describe("the answer is lost after Kit applied the write", () => {
  it("the retry changes nothing: one subscriber, each tag once", async () => {
    const { fake, conn, seeds } = await setupMapped();
    fake.applyThenDrop("POST /v4/bulk/tags/subscribers", 1);
    await deliverMany(conn, ["t1"]);
    const runs = await drainWithRetries();
    expect(runs).toHaveLength(2);
    expect((await row(conn.id, "t1"))?.status).toBe("done");
    const subs = [...fake.subscribers.values()].filter(
      (s) => s.email_address === "t1@example.com",
    );
    expect(subs).toHaveLength(1);
    expect(
      fake.tagsOf(subs[0]!.id).filter((t) => t === seeds.tagSwimming),
    ).toHaveLength(1);
  });
});

describe("one bad submission never blocks its batch", () => {
  it("an undecryptable payload is retried on its own; the others are done", async () => {
    const { conn } = await setupMapped();
    await deliverMany(conn, ["ok1", "bad", "ok2"]);
    await env.DB.prepare(
      "UPDATE submissions SET payload_enc = 'AAAA.AAAA' WHERE submission_id = 'bad'",
    ).run();
    const run = await drain();
    expect(run.retried.map((r) => r.job.submissionId)).toEqual(["bad"]);
    expect((await row(conn.id, "ok1"))?.status).toBe("done");
    expect((await row(conn.id, "ok2"))?.status).toBe("done");
    expect((await row(conn.id, "bad"))?.status).toBe("pending");
  });

  it("a message for a submission that is already done writes nothing to Kit", async () => {
    const { fake, conn } = await setupMapped();
    await deliverMany(conn, ["d1"]);
    const [job] = queue.sent;
    await drain();
    const before = fake.apiCalls().length;
    await runQueue([job!]);
    expect(fake.apiCalls()).toHaveLength(before);
  });
});
