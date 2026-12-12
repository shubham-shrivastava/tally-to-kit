/**
 * Mapping faults: F3 out-of-order, F13 deleted tag, F14 deleted custom field,
 * F15 disabled sequence and archived form, F16 Kit webhook duplicates and
 * stale timestamps, F20 bulk tag failure, F21 more than 10 fields.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { now } from "../../src/core/runtime";
import type { FakeKit } from "../helpers/fake-kit";
import {
  K,
  OPT,
  call,
  defaultMapping,
  deliver,
  drain,
  newFakeKit,
  row,
  saveMapping,
  setupMapped,
  submission,
  type Seeds,
} from "../helpers/app";

const connectionStatus = async (id: string) =>
  env.DB.prepare("SELECT status, status_reason FROM connections WHERE id = ?")
    .bind(id)
    .first<{ status: string; status_reason: string | null }>();

describe("F3: two submissions from one person, newest delivered first", () => {
  for (const order of [
    "newest first, processed in between",
    "both queued, delivered newest first",
  ]) {
    it(`final fields are the newest; tags from both are present (${order})`, async () => {
      const { fake, conn, accountId, seeds } = await setupMapped();
      const older = submission({
        submissionId: "old",
        email: "same@example.com",
        text: "Old",
        createdAt: "2026-12-12T10:00:00.000Z",
        checkboxes: [OPT.skiing],
      });
      const newer = submission({
        submissionId: "new",
        email: "same@example.com",
        text: "New",
        createdAt: "2026-12-12T10:05:00.000Z",
        checkboxes: [OPT.swimming],
      });
      await deliver(conn.id, conn.secret, newer);
      if (order.includes("in between")) await drain(accountId);
      await deliver(conn.id, conn.secret, older);
      await drain(accountId);
      const sub = fake.subscriberByEmail("same@example.com")!;
      expect(sub.fields.bio).toBe("New");
      expect(sub.first_name).toBe("New");
      expect(fake.tagsOf(sub.id)).toEqual(
        expect.arrayContaining([seeds.tagSwimming, seeds.tagSkiing]),
      );
      expect((await row(conn.id, "old"))?.status).toBe("done");
      if (order.includes("in between"))
        expect((await row(conn.id, "old"))?.outcome).toBe(
          "applied_stale_fields_skipped",
        );
    });
  }
});

describe("F13: a mapped tag is deleted in Kit", () => {
  it("parks the row as mapping_broken (never green); after remap and retry it is done", async () => {
    const { fake, conn, accountId, seeds, cookie } = await setupMapped();
    fake.deleteTag(seeds.tagSkiing);
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "tg1", email: "tg@example.com" }),
    );
    await drain(accountId);
    expect(await row(conn.id, "tg1")).toMatchObject({
      status: "parked",
      park_reason: `mapping_broken:tag:${seeds.tagSkiing}`,
    });
    expect((await connectionStatus(conn.id))?.status).toBe("mapping_broken");

    // The old mapping no longer saves: the tag is gone.
    expect(
      (await saveMapping(cookie, conn.id, defaultMapping(seeds))).status,
    ).toBe(422);
    const remapped = {
      ...defaultMapping(seeds),
      optionTags: [
        {
          sourceKey: K.checkboxes,
          optionId: OPT.swimming,
          tagId: seeds.tagSwimming,
        },
      ],
    };
    const saved = await saveMapping(cookie, conn.id, remapped);
    expect(await saved.json()).toMatchObject({ unparked: 1 });
    await drain(accountId);
    expect((await row(conn.id, "tg1"))?.status).toBe("done");
    expect((await connectionStatus(conn.id))?.status).toBe("active");
  });

  it("the Retry button re-runs a parked row once the creator fixed Kit", async () => {
    const { fake, conn, accountId, seeds, cookie } = await setupMapped();
    fake.deleteTag(seeds.tagSkiing);
    await deliver(conn.id, conn.secret, submission({ submissionId: "tg2" }));
    await drain(accountId);
    fake.tags.set(seeds.tagSkiing, "skiing"); // creator restores the tag in Kit
    expect(
      (
        await call(`/api/connections/${conn.id}/inbox/tg2/retry`, {
          method: "POST",
          cookie,
        })
      ).status,
    ).toBe(200);
    await drain(accountId);
    expect((await row(conn.id, "tg2"))?.status).toBe("done");
  });
});

describe("F14: a mapped custom field is deleted in Kit", () => {
  for (const mode of ["warnings", "error"] as const) {
    it(`is parked, never silently green (Kit answers with ${mode === "warnings" ? "a warnings array" : "a 422"}; probe P1)`, async () => {
      const fake = newFakeKit();
      fake.unknownFieldMode = mode;
      const { conn, accountId } = await setupMapped({ fake });
      fake.deleteField("bio");
      await deliver(conn.id, conn.secret, submission({ submissionId: "cf1" }));
      await drain(accountId);
      expect(await row(conn.id, "cf1")).toMatchObject({
        status: "parked",
        park_reason: expect.stringMatching(/^mapping_broken:custom_field:/),
      });
    });
  }
});

describe("F15: sequence disabled, form archived", () => {
  it("a disabled sequence parks the row", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    fake.sequences.get(seeds.sequence)!.active = false;
    await deliver(conn.id, conn.secret, submission({ submissionId: "sq1" }));
    await drain(accountId);
    expect(await row(conn.id, "sq1")).toMatchObject({
      status: "parked",
      park_reason: `mapping_broken:sequence_inactive:${seeds.sequence}`,
    });
  });

  it("an archived form parks the row", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    fake.forms.get(seeds.form)!.archived = true;
    await deliver(conn.id, conn.secret, submission({ submissionId: "fm1" }));
    await drain(accountId);
    expect(await row(conn.id, "fm1")).toMatchObject({
      status: "parked",
      park_reason: `mapping_broken:form_unavailable:${seeds.form}`,
    });
  });
});

describe("F20: bulk tag call with one deleted tag", () => {
  it("200 with a failures array is parked as mapping_broken, not green", async () => {
    const fourTags = (s: Seeds) => ({
      ...defaultMapping(s),
      optionTags: [],
      hiddenRules: [],
      alwaysTagIds: [s.tagSwimming, s.tagSkiing, s.tagNewsletter, s.tagHard],
    });
    const { fake, conn, accountId, seeds } = await setupMapped({
      mapping: fourTags,
    });
    fake.deleteTag(seeds.tagHard);
    await deliver(conn.id, conn.secret, submission({ submissionId: "bk1" }));
    await drain(accountId);
    expect(
      fake.apiCalls((c) => c.path === "/v4/bulk/tags/subscribers"),
    ).toHaveLength(1);
    expect(await row(conn.id, "bk1")).toMatchObject({
      status: "parked",
      park_reason: expect.stringMatching(/^mapping_broken:tag:/),
    });
  });
});

describe("F21: more than 10 mapped fields", () => {
  const FIELD_KEYS = [
    K.text,
    K.number,
    K.phone,
    "question_w2XEjm",
    "question_3xrXrn",
    "question_mZ8jow",
    "question_3Nrpl3",
    K.rating,
    "question_wbq5L3",
    K.hidden,
    K.multiSelect,
    K.dropdown,
    "question_wa9QBw_currency",
    "question_wa9QBw_price",
  ];
  const manyFields = (fake: FakeKit) => (s: Seeds) => {
    FIELD_KEYS.forEach((_, i) => fake.addField(`f${i}`));
    return {
      ...defaultMapping(s),
      fields: FIELD_KEYS.map((sourceKey, i) => ({
        sourceKey,
        kitFieldKey: `f${i}`,
      })),
    };
  };

  for (const applies of [true, false]) {
    it(`writes 14 fields in synchronous chunks of 10 and 4, all readable at once (upsert ${applies ? "applies" : "ignores"} fields for existing subscribers; probe P2)`, async () => {
      const fake = newFakeKit();
      fake.upsertAppliesFieldsToExisting = applies;
      const { conn, accountId } = await setupMapped({
        fake,
        mapping: manyFields(fake),
      });
      await deliver(
        conn.id,
        conn.secret,
        submission({ submissionId: "m1", email: "many@example.com" }),
      );
      await drain(accountId);
      await deliver(
        conn.id,
        conn.secret,
        submission({
          submissionId: "m2",
          email: "many@example.com",
          text: "Second",
          createdAt: new Date(now() + 60_000).toISOString(),
        }),
      );
      await drain(accountId);
      expect(fake.requests.some((r) => r.status === 202)).toBe(false);
      expect(fake.pendingAsyncFields).toHaveLength(0);
      const sub = fake.subscriberByEmail("many@example.com")!;
      expect(
        FIELD_KEYS.every(
          (_, i) =>
            sub.fields[`f${i}`] !== null && sub.fields[`f${i}`] !== undefined,
        ),
      ).toBe(true);
      expect(sub.fields.f0).toBe("Second");
      expect((await row(conn.id, "m2"))?.status).toBe("done");
    });
  }
});

/** Kit webhook signing, done here with WebCrypto independently of the app. */
async function kitSign(
  secret: string,
  t: number,
  body: string,
): Promise<string> {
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
  );
  return `t=${t},v1=${sig.toHex()}`;
}

describe("F16: Kit webhooks, duplicates and stale timestamps", () => {
  async function kitDelivery(
    fake: FakeKit,
    accountId: number,
    events: unknown[],
    t = Math.floor(now() / 1000),
  ) {
    const secret = [...fake.webhookEndpoints.values()][0]!.secret;
    const body = JSON.stringify({ delivery_id: 1, events });
    return call(`/hooks/kit/${accountId}`, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "X-Kit-Signature": await kitSign(secret, t, body),
      },
    });
  }

  it("install registers the endpoint for the four mapping events", async () => {
    const { fake } = await setupMapped();
    expect([...fake.webhookEndpoints.values()][0]!.events.sort()).toEqual([
      "custom_field.deleted",
      "sequence.deleted",
      "sequence.disabled",
      "tag.deleted",
    ]);
  });

  it("tag.deleted marks the connection broken; a duplicate event id is ignored", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    const event = {
      id: crypto.randomUUID(),
      type: "tag.deleted",
      created: "2026-12-12T00:00:00Z",
      data: { tag: { id: seeds.tagSkiing, name: "skiing" } },
    };
    expect((await kitDelivery(fake, accountId, [event])).status).toBe(200);
    expect(await connectionStatus(conn.id)).toMatchObject({
      status: "mapping_broken",
      status_reason: `tag_deleted:${seeds.tagSkiing}`,
    });
    await env.DB.prepare(
      "UPDATE connections SET status = 'active', status_reason = NULL WHERE id = ?",
    )
      .bind(conn.id)
      .run();
    expect((await kitDelivery(fake, accountId, [event])).status).toBe(200);
    expect((await connectionStatus(conn.id))?.status).toBe("active"); // duplicate: no effect
  });

  it("custom_field.deleted and sequence.disabled are matched; unrelated ids are not", async () => {
    const { fake, conn, accountId, seeds } = await setupMapped();
    await kitDelivery(fake, accountId, [
      {
        id: crypto.randomUUID(),
        type: "tag.deleted",
        data: { tag: { id: 999_999 } },
      },
    ]);
    expect((await connectionStatus(conn.id))?.status).toBe("active");
    await kitDelivery(fake, accountId, [
      {
        id: crypto.randomUUID(),
        type: "custom_field.deleted",
        data: { custom_field: { id: 1, key: "bio" } },
      },
    ]);
    expect((await connectionStatus(conn.id))?.status_reason).toBe(
      "custom_field_deleted:bio",
    );
    await kitDelivery(fake, accountId, [
      {
        id: crypto.randomUUID(),
        type: "sequence.disabled",
        data: { sequence: { id: seeds.sequence } },
      },
    ]);
    expect((await connectionStatus(conn.id))?.status_reason).toBe(
      `sequence_disabled:${seeds.sequence}`,
    );
  });

  it("a stale timestamp or a bad signature is rejected with 401", async () => {
    const { fake, accountId } = await setupMapped();
    const event = {
      id: crypto.randomUUID(),
      type: "tag.deleted",
      data: { tag: { id: 1 } },
    };
    expect(
      (
        await kitDelivery(
          fake,
          accountId,
          [event],
          Math.floor(now() / 1000) - 400,
        )
      ).status,
    ).toBe(401);
    const body = JSON.stringify({ delivery_id: 1, events: [event] });
    const bad = await call(`/hooks/kit/${accountId}`, {
      method: "POST",
      body,
      headers: {
        "X-Kit-Signature": `t=${Math.floor(now() / 1000)},v1=${"0".repeat(64)}`,
      },
    });
    expect(bad.status).toBe(401);
  });

  it("an account whose Kit has webhooks switched off still installs (404 from Kit)", async () => {
    const fake = newFakeKit();
    fake.webhooksEnabled = false;
    const { accountId } = await setupMapped({ fake });
    const acct = await env.DB.prepare(
      "SELECT kit_webhook_endpoint_id FROM accounts WHERE id = ?",
    )
      .bind(accountId)
      .first<{ kit_webhook_endpoint_id: number | null }>();
    expect(acct?.kit_webhook_endpoint_id).toBeNull();
    expect(
      (await call(`/hooks/kit/${accountId}`, { method: "POST", body: "{}" }))
        .status,
    ).toBe(404);
  });
});
