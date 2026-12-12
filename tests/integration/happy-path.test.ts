/**
 * The whole path once, end to end: install, connect a form, map it, submit,
 * queue, Kit. Plus the daily clean-up.
 */
import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import {
  call,
  deliver,
  drain,
  queue,
  row,
  setupMapped,
  testEnv,
} from "../helpers/app";
import { K, submission } from "../helpers/payloads";

describe("install -> connect -> map -> submit -> Kit", () => {
  it("turns one Tally submission into one Kit subscriber with fields, tags, sequence and form", async () => {
    const { fake, conn, seeds } = await setupMapped();
    const raw = submission({
      submissionId: "happy1",
      email: "Alice@Example.com",
      text: "Hello",
      number: 10,
    });
    expect((await deliver(conn.id, conn.secret, raw)).status).toBe(200);
    expect(queue.sent).toEqual([
      expect.objectContaining({
        connectionId: conn.id,
        submissionId: "happy1",
      }),
    ]);
    const pending = await row(conn.id, "happy1");
    expect(pending?.status).toBe("pending");
    expect(pending?.payload_enc).not.toContain("Alice"); // stored encrypted

    await drain();

    const done = await row(conn.id, "happy1");
    expect(done).toMatchObject({ status: "done", payload_enc: null });
    const sub = fake.subscriberByEmail("alice@example.com")!;
    expect(sub.first_name).toBe("Hello");
    expect(sub.fields).toMatchObject({
      bio: "Hello",
      score: "10",
      phone: "+32491223344",
    });
    // Ticked in the fixture: Swimming and Skiing; hidden utm_campaign = newsletter.
    expect(fake.tagsOf(sub.id).sort()).toEqual(
      [seeds.tagSwimming, seeds.tagSkiing, seeds.tagNewsletter].sort(),
    );
    expect(fake.sequenceMembers.has(`${seeds.sequence}:${sub.id}`)).toBe(true);
    expect(fake.formMembers.has(`${seeds.form}:${sub.id}`)).toBe(true);
  });

  it("the settings API shows the form, its questions (never answers) and the submission", async () => {
    const { conn, cookie } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "s1" }));
    const me = await (
      await call("/api/me", { cookie })
    ).json<{
      connections: Array<{
        id: string;
        webhook_url: string;
        fields: unknown[];
      }>;
      recent: Array<{ submission_id: string; status: string }>;
    }>();
    const [connection] = me.connections;
    expect(connection?.webhook_url).toBe(
      `https://t2k.test/hooks/tally/${conn.id}`,
    );
    expect(JSON.stringify(connection?.fields)).toContain(K.email);
    expect(JSON.stringify(connection?.fields)).not.toContain(
      "alice@example.com",
    );
    expect(me.recent).toMatchObject([
      { submission_id: "s1", status: "pending" },
    ]);
  });

  it("the daily clean-up queues again a submission pending for over a day", async () => {
    const { conn } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "lost" }));
    queue.sent = []; // its queue message is gone
    await env.DB.prepare(
      "UPDATE submissions SET updated_at = ? WHERE submission_id = 'lost'",
    )
      .bind(Date.now() - 25 * 3600_000)
      .run();
    await worker.scheduled(createScheduledController(), testEnv);
    expect(queue.sent.map((j) => j.submissionId)).toEqual(["lost"]);
    await drain();
    expect((await row(conn.id, "lost"))?.status).toBe("done");
  });

  it("the daily clean-up deletes submissions done 30 days ago and keeps parked ones", async () => {
    const { conn } = await setupMapped();
    for (const id of ["old-done", "old-parked", "new-done"])
      await deliver(conn.id, conn.secret, submission({ submissionId: id }));
    const old = Date.now() - 31 * 24 * 3600_000;
    await env.DB.prepare(
      "UPDATE submissions SET status = CASE submission_id WHEN 'old-parked' THEN 'parked' ELSE 'done' END, updated_at = CASE WHEN submission_id LIKE 'old%' THEN ? ELSE updated_at END",
    )
      .bind(old)
      .run();
    await worker.scheduled(createScheduledController(), testEnv);
    expect(await row(conn.id, "old-done")).toBeNull();
    expect(await row(conn.id, "old-parked")).not.toBeNull();
    expect(await row(conn.id, "new-done")).not.toBeNull();
  });
});
