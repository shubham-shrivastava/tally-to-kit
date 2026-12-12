import { describe, expect, it } from "vitest";
import tally from "../fixtures/tally/form-response-all-types.json";
import {
  buildPlan,
  chunk,
  MappingSchema,
  stringValue,
  type Mapping,
} from "../../src/core/mapping";
import { parseTally } from "../../src/sources/tally/parse";
import type { NormalizedSubmission } from "../../src/sources/types";
import { K, OPT } from "../helpers/app";

function sub(edit?: (b: typeof tally.body) => void): NormalizedSubmission {
  const b = structuredClone(tally.body);
  edit?.(b);
  const r = parseTally(new TextEncoder().encode(JSON.stringify(b)));
  if (!r.ok) throw new Error(r.reason);
  return r.submission;
}

const base: Mapping = {
  emailFieldKey: K.email,
  firstNameFieldKey: K.text,
  fields: [],
  optionTags: [],
  hiddenRules: [],
  alwaysTagIds: [],
  sequenceId: null,
  formId: null,
  consentFieldKey: null,
};

function write(m: Partial<Mapping>, s = sub()) {
  const p = buildPlan(s, { ...base, ...m });
  if (p.kind !== "write")
    throw new Error(`expected write, got ${JSON.stringify(p)}`);
  return p;
}

describe("buildPlan", () => {
  it("maps email and first name", () => {
    const p = write({});
    expect(p.email).toBe("alice@example.com");
    expect(p.firstName).toBe("Hello");
  });

  it("option id to tag, using the checkbox aggregate entry once", () => {
    const p = write({
      optionTags: [
        { sourceKey: K.checkboxes, optionId: OPT.swimming, tagId: 1 },
        { sourceKey: K.checkboxes, optionId: OPT.skiing, tagId: 2 },
        { sourceKey: K.checkboxes, optionId: OPT.soccer, tagId: 3 },
      ],
    });
    expect(p.tagIds).toEqual([1, 2]); // Soccer not ticked
  });

  it("keys on option ids, not texts: a renamed option still maps", () => {
    const renamed = sub((b) => {
      const f = b.data.fields.find((x) => x.key === K.checkboxes) as {
        options: Array<{ id: string; text: string }>;
      };
      f.options = f.options.map((o) => ({
        ...o,
        text: o.text.toUpperCase() + " (renamed)",
      }));
    });
    expect(
      write(
        {
          optionTags: [
            { sourceKey: K.checkboxes, optionId: OPT.swimming, tagId: 1 },
          ],
        },
        renamed,
      ).tagIds,
    ).toEqual([1]);
  });

  it("an option deleted in Tally (unknown id) is skipped, never fails", () => {
    const s = sub((b) => {
      (
        b.data.fields.find((x) => x.key === K.checkboxes) as { value: string[] }
      ).value = [OPT.swimming, "deleted-option-id"];
    });
    const p = write(
      {
        optionTags: [
          { sourceKey: K.checkboxes, optionId: OPT.swimming, tagId: 1 },
        ],
      },
      s,
    );
    expect(p.tagIds).toEqual([1]);
  });

  it("hidden field value rule", () => {
    expect(
      write({
        hiddenRules: [{ sourceKey: K.hidden, equals: "newsletter", tagId: 9 }],
      }).tagIds,
    ).toEqual([9]);
    expect(
      write({
        hiddenRules: [{ sourceKey: K.hidden, equals: "other", tagId: 9 }],
      }).tagIds,
    ).toEqual([]);
  });

  it("dedupes tags across rules and always-tags", () => {
    const p = write({
      alwaysTagIds: [5, 1],
      optionTags: [
        { sourceKey: K.checkboxes, optionId: OPT.swimming, tagId: 1 },
      ],
    });
    expect(p.tagIds).toEqual([5, 1]);
  });

  it("numbers become strings; choices become their texts", () => {
    const p = write({
      fields: [
        { sourceKey: K.number, kitFieldKey: "n" },
        { sourceKey: K.rating, kitFieldKey: "r" },
        { sourceKey: K.multiSelect, kitFieldKey: "sports" },
        { sourceKey: K.dropdown, kitFieldKey: "level" },
      ],
    });
    expect(Object.fromEntries(p.fields)).toEqual({
      n: "10",
      r: "4",
      sports: "Golf, Surf",
      level: "Hard",
    });
  });

  it("unsupported types are skipped", () => {
    expect(
      write({ fields: [{ sourceKey: K.fileUpload, kitFieldKey: "file" }] })
        .fields,
    ).toEqual([]);
  });

  it("an unanswered field never overwrites with an empty value", () => {
    const s = sub((b) => {
      (
        b.data.fields.find((x) => x.key === K.text) as { value: unknown }
      ).value = null;
    });
    expect(
      write({ fields: [{ sourceKey: K.text, kitFieldKey: "bio" }] }, s).fields,
    ).toEqual([]);
  });

  it("consent gate false skips the submission", () => {
    const s = sub((b) => {
      (
        b.data.fields.find((x) => x.key === K.checkboxes) as { value: unknown }
      ).value = [];
    });
    expect(buildPlan(s, { ...base, consentFieldKey: K.checkboxes })).toEqual({
      kind: "skip",
      reason: "no_consent",
    });
    expect(
      buildPlan(sub(), { ...base, consentFieldKey: K.checkboxes }).kind,
    ).toBe("write");
  });

  it("missing or invalid email is a reject (Permanent), never a Kit call", () => {
    expect(
      buildPlan(
        sub(
          (b) =>
            ((
              b.data.fields.find((x) => x.key === K.email) as { value: unknown }
            ).value = null),
        ),
        base,
      ),
    ).toEqual({ kind: "reject", reason: "missing_email" });
    expect(
      buildPlan(
        sub(
          (b) =>
            ((
              b.data.fields.find((x) => x.key === K.email) as { value: unknown }
            ).value = "not an email"),
        ),
        base,
      ),
    ).toEqual({ kind: "reject", reason: "invalid_email" });
  });

  it("two email fields: the mapped key decides", () => {
    const paymentEmail = "question_wa9QBw_email";
    const s = sub((b) => {
      (
        b.data.fields.find((x) => x.key === paymentEmail) as { value: unknown }
      ).value = "payer@example.com";
    });
    expect(write({ emailFieldKey: paymentEmail }, s).email).toBe(
      "payer@example.com",
    );
    expect(write({}, s).email).toBe("alice@example.com");
  });

  it("never sends the same Kit field twice", () => {
    const p = write({
      fields: [
        { sourceKey: K.text, kitFieldKey: "bio" },
        { sourceKey: K.number, kitFieldKey: "bio" },
      ],
    });
    expect(p.fields).toEqual([["bio", "Hello"]]);
  });
});

describe("helpers", () => {
  it("chunk splits into synchronous groups of 10", () => {
    expect(
      chunk(
        Array.from({ length: 14 }, (_, i) => i),
        10,
      ).map((c) => c.length),
    ).toEqual([10, 4]);
  });
  it("stringValue", () => {
    expect(stringValue({ key: "k", label: "", type: "X", value: true })).toBe(
      "true",
    );
    expect(
      stringValue({ key: "k", label: "", type: "X", value: Number.NaN }),
    ).toBeNull();
    expect(stringValue(undefined)).toBeNull();
  });
  it("MappingSchema", () => {
    expect(MappingSchema.safeParse(base).success).toBe(true);
    expect(
      MappingSchema.safeParse({ ...base, emailFieldKey: "" }).success,
    ).toBe(false);
    expect(
      MappingSchema.safeParse({ ...base, alwaysTagIds: ["1"] }).success,
    ).toBe(false);
    expect(
      MappingSchema.safeParse({
        ...base,
        fields: Array.from({ length: 141 }, () => ({
          sourceKey: "a",
          kitFieldKey: "b",
        })),
      }).success,
    ).toBe(false);
    expect(MappingSchema.safeParse(null).success).toBe(false);
  });
});
