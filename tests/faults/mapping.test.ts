/**
 * Mapping faults: the creator deletes or disables something in Kit that a
 * mapping points at. The submission is parked (never marked done) until the
 * creator fixes the mapping or presses Retry.
 */
import { describe, expect, it } from "vitest";
import type { FakeKit } from "../helpers/fake-kit";
import {
  call,
  createConnection,
  defaultMapping,
  install,
  seed,
  deliver,
  drain,
  newFakeKit,
  queue,
  row,
  saveMapping,
  setupMapped,
  type Seeds,
} from "../helpers/app";
import { K, OPT, submission } from "../helpers/payloads";

describe("a mapped tag is deleted in Kit", () => {
  it("parks the submission; after a new mapping is saved it is sent again and done", async () => {
    const { fake, conn, seeds, cookie } = await setupMapped();
    fake.deleteTag(seeds.tagSkiing);
    await deliver(conn.id, conn.secret, submission({ submissionId: "tg1" }));
    await drain();
    expect(await row(conn.id, "tg1")).toMatchObject({
      status: "parked",
      reason: "tag: Tag does not exist",
    });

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
    expect(await saved.json()).toEqual({ retried: 1 });
    await drain();
    expect((await row(conn.id, "tg1"))?.status).toBe("done");
  });

  it("the Retry button sends it again once the creator restored the tag", async () => {
    const { fake, conn, seeds, cookie } = await setupMapped();
    fake.deleteTag(seeds.tagSkiing);
    await deliver(conn.id, conn.secret, submission({ submissionId: "tg2" }));
    await drain();
    fake.tags.set(seeds.tagSkiing, "skiing");
    const retry = await call(
      `/api/connections/${conn.id}/submissions/tg2/retry`,
      {
        method: "POST",
        cookie,
      },
    );
    expect(retry.status).toBe(200);
    await drain();
    expect((await row(conn.id, "tg2"))?.status).toBe("done");
  });

  it("Retry on a submission that is already in Kit is refused and queues nothing", async () => {
    const { conn, cookie } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "done1" }));
    await drain();
    const retry = await call(
      `/api/connections/${conn.id}/submissions/done1/retry`,
      {
        method: "POST",
        cookie,
      },
    );
    expect(retry.status).toBe(409);
    expect(queue.sent).toHaveLength(0);
  });
});

describe("a mapped custom field is deleted in Kit", () => {
  for (const mode of ["warnings", "error"] as const) {
    it(`parks the submission (Kit answers with ${mode === "warnings" ? "a warnings list" : "a 422"})`, async () => {
      const fake = newFakeKit();
      fake.unknownFieldMode = mode;
      const { conn } = await setupMapped({ fake });
      fake.deleteField("bio");
      await deliver(conn.id, conn.secret, submission({ submissionId: "cf1" }));
      await drain();
      expect(await row(conn.id, "cf1")).toMatchObject({
        status: "parked",
        reason: expect.stringMatching(/^PUT \/v4\/subscribers\/\d+: /),
      });
    });
  }
});

describe("a mapped sequence is disabled, a mapped form archived", () => {
  it("a disabled sequence parks the submission", async () => {
    const { fake, conn, seeds } = await setupMapped();
    fake.sequences.get(seeds.sequence)!.active = false;
    await deliver(conn.id, conn.secret, submission({ submissionId: "sq1" }));
    await drain();
    expect(await row(conn.id, "sq1")).toMatchObject({
      status: "parked",
      reason: expect.stringContaining(`/v4/sequences/${seeds.sequence}/`),
    });
  });

  it("an archived form parks the submission", async () => {
    const { fake, conn, seeds } = await setupMapped();
    fake.forms.get(seeds.form)!.archived = true;
    await deliver(conn.id, conn.secret, submission({ submissionId: "fm1" }));
    await drain();
    expect(await row(conn.id, "fm1")).toMatchObject({
      status: "parked",
      reason: expect.stringContaining(`/v4/forms/${seeds.form}/`),
    });
  });
});

describe("more than 10 mapped custom fields", () => {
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

  it("writes 14 fields in groups of 10 and 4, so Kit applies them at once", async () => {
    const fake = newFakeKit();
    const { conn } = await setupMapped({ fake, mapping: manyFields(fake) });
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "m1", email: "many@example.com" }),
    );
    await drain();
    expect(fake.requests.some((r) => r.status === 202)).toBe(false);
    expect(fake.pendingAsyncFields).toHaveLength(0);
    const sub = fake.subscriberByEmail("many@example.com")!;
    expect(FIELD_KEYS.every((_, i) => sub.fields[`f${i}`] != null)).toBe(true);
    expect((await row(conn.id, "m1"))?.status).toBe("done");
  });
});

describe("a submission that arrives before any mapping is saved", () => {
  it("is parked, then sent when the mapping is saved", async () => {
    const fake = newFakeKit();
    const seeds = seed(fake);
    const { cookie } = await install(fake);
    const conn = await createConnection(cookie);
    await deliver(conn.id, conn.secret, submission({ submissionId: "early" }));
    await drain();
    expect(await row(conn.id, "early")).toMatchObject({
      status: "parked",
      reason: "no_mapping",
    });
    await saveMapping(cookie, conn.id, defaultMapping(seeds));
    await drain();
    expect((await row(conn.id, "early"))?.status).toBe("done");
  });
});
