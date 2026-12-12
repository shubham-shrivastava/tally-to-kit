import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { testControls } from "../../src/core/runtime";
import {
  K,
  OPT,
  call,
  deliver,
  drain,
  row,
  setupMapped,
  stub,
  submission,
} from "../helpers/app";

describe("install -> connect -> map -> submit -> Kit", () => {
  it("turns one Tally submission into one Kit subscriber with fields, tags, sequence and form", async () => {
    const { fake, conn, seeds, accountId } = await setupMapped();
    const raw = submission({
      submissionId: "happy1",
      email: "Alice@Example.com",
      text: "Hello",
      number: 10,
    });
    const res = await deliver(conn.id, conn.secret, raw);
    expect(res.status).toBe(200);
    expect((await row(conn.id, "happy1"))?.status).toBe("pending");

    await drain(accountId);

    const r = await row(conn.id, "happy1");
    expect(r?.status).toBe("done");
    expect(r?.outcome).toBe("applied");
    const sub = fake.subscriberByEmail("alice@example.com")!;
    expect(sub).toBeTruthy();
    expect(r?.kit_subscriber_id).toBe(sub.id);
    expect(sub.first_name).toBe("Hello");
    expect(sub.fields).toMatchObject({
      bio: "Hello",
      score: "10",
      phone: "+32491223344",
    });
    // Checkboxes ticked in the fixture: Swimming and Skiing; hidden utm_campaign = newsletter.
    expect(fake.tagsOf(sub.id).sort()).toEqual(
      [seeds.tagSwimming, seeds.tagSkiing, seeds.tagNewsletter].sort(),
    );
    expect(fake.sequenceMembers.has(`${seeds.sequence}:${sub.id}`)).toBe(true);
    expect(fake.formMembers.has(`${seeds.form}:${sub.id}`)).toBe(true);
  });

  it("stores tokens encrypted: no plaintext token in the Durable Object's storage", async () => {
    const { fake, accountId } = await setupMapped();
    const tokens = [...fake.accessTokens.keys(), ...fake.refreshTokens.keys()];
    const stored = await runInDurableObject(
      stub(accountId),
      async (_i, state) => {
        const all = await state.storage.list();
        return JSON.stringify([...all.entries()]);
      },
    );
    expect(stored).toContain('"tokens"');
    for (const t of tokens) expect(stored).not.toContain(t);
    // And never in D1.
    const d1 = JSON.stringify(
      (await env.DB.prepare("SELECT * FROM accounts").all()).results,
    );
    for (const t of tokens) expect(d1).not.toContain(t);
  });

  it("stores the submission payload encrypted in D1", async () => {
    const { conn } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "enc1", email: "secret-person@example.com" }),
    );
    const r = await env.DB.prepare(
      "SELECT payload_enc FROM inbox WHERE submission_id = 'enc1'",
    ).first<{ payload_enc: string }>();
    expect(r?.payload_enc).toMatch(/^[\w+/=]+\.[\w+/=]+$/);
    expect(r?.payload_enc).not.toContain("secret-person");
  });

  it("processes on its own when alarms are real (no manual drive)", async () => {
    testControls.setManualAlarms(false);
    const { fake, conn } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "auto1", email: "auto@example.com" }),
    );
    let status = "";
    for (let i = 0; i < 50 && status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await row(conn.id, "auto1"))?.status ?? "";
    }
    expect(status).toBe("done");
    expect(fake.subscriberByEmail("auto@example.com")).toBeTruthy();
  });

  it("serves the settings page and the API to the signed-in creator only", async () => {
    const { cookie, conn } = await setupMapped();
    expect((await call("/api/me")).status).toBe(401);
    const me = await call("/api/me", { cookie });
    expect(me.status).toBe(200);
    const body = (await me.json()) as {
      connections: Array<{ id: string; mapping: unknown }>;
    };
    expect(body.connections.map((c) => c.id)).toContain(conn.id);
    const page = await call("/settings", { cookie });
    expect(page.headers.get("Content-Security-Policy")).toContain(
      "script-src 'self'",
    );
    expect(await page.text()).toContain("/settings.js");
    void K;
    void OPT;
  });
});
