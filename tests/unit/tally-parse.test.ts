import { describe, expect, it } from "vitest";
import tally from "../fixtures/tally/form-response-all-types.json";
import {
  canonicalContent,
  isPerOptionCheckboxEntry,
  parseTally,
} from "../../src/sources/tally/parse";

const enc = (v: unknown) =>
  new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));

describe("parseTally on the documented example (every field type)", () => {
  const r = parseTally(enc(tally.rawBody));
  if (!r.ok) throw new Error("fixture must parse");
  const sub = r.submission;

  it("reads ids and the submission time", () => {
    expect(sub.submissionId).toBe("2wgx4n");
    expect(sub.eventId).toBe("a4cb511e-d513-4fa5-baee-b815d718dfd1");
    expect(sub.formId).toBe("VwbNEw");
    expect(sub.occurredAt).toBe(Date.parse("2023-06-28T15:00:21.000Z"));
  });

  it("keeps every field, with options for choice types", () => {
    expect(sub.fields).toHaveLength(tally.body.data.fields.length);
    const types = new Set(sub.fields.map((f) => f.type));
    for (const t of [
      "INPUT_EMAIL",
      "INPUT_TEXT",
      "TEXTAREA",
      "INPUT_NUMBER",
      "HIDDEN_FIELDS",
      "CALCULATED_FIELDS",
      "MULTIPLE_CHOICE",
      "CHECKBOXES",
      "DROPDOWN",
      "MULTI_SELECT",
      "FILE_UPLOAD",
      "PAYMENT",
      "RATING",
      "RANKING",
      "LINEAR_SCALE",
      "SIGNATURE",
      "MATRIX",
    ])
      expect(types.has(t)).toBe(true);
    const ms = sub.fields.find((f) => f.type === "MULTI_SELECT")!;
    expect(ms.options?.map((o) => o.text)).toEqual([
      "Golf",
      "Surf",
      "Climbing",
    ]);
  });

  it("tells the checkbox aggregate entry from the per-option booleans", () => {
    const boxes = sub.fields.filter((f) => f.type === "CHECKBOXES");
    expect(boxes).toHaveLength(4);
    const aggregate = boxes.find((f) => Array.isArray(f.value))!;
    expect(isPerOptionCheckboxEntry(aggregate, sub.fields)).toBe(false);
    for (const b of boxes.filter((f) => typeof f.value === "boolean"))
      expect(isPerOptionCheckboxEntry(b, sub.fields)).toBe(true);
  });

  it("hashes answers only: a resend with a new eventId and new signed PDF URL hashes the same", () => {
    const resend = structuredClone(tally.body);
    resend.eventId = "another-event-id";
    resend.createdAt = "2030-01-01T00:00:00.000Z";
    resend.data.submissionPdfUrl =
      "https://api.tally.so/forms/x/pdf?accessToken=OTHER";
    const r2 = parseTally(enc(resend));
    if (!r2.ok) throw new Error();
    expect(canonicalContent(r2.submission)).toBe(canonicalContent(sub));
    const edited = structuredClone(tally.body);
    (edited.data.fields[3] as { value: unknown }).value = "Changed";
    const r3 = parseTally(enc(edited));
    if (!r3.ok) throw new Error();
    expect(canonicalContent(r3.submission)).not.toBe(canonicalContent(sub));
  });
});

describe("parseTally rejects malformed payloads with a reason", () => {
  const cases: Array<[string, Uint8Array, string]> = [
    ["not UTF-8", new Uint8Array([0xc3, 0x28]), "not_utf8"],
    ["not JSON", enc("{nope"), "not_json"],
    ["an array", enc([]), "not_an_object"],
    [
      "wrong event type",
      enc({ ...tally.body, eventType: "OTHER" }),
      "unknown_event_type",
    ],
    ["no data", enc({ eventType: "FORM_RESPONSE" }), "no_data"],
    [
      "no submission id",
      enc({ eventType: "FORM_RESPONSE", data: { fields: [] } }),
      "no_submission_id",
    ],
    [
      "no fields",
      enc({ eventType: "FORM_RESPONSE", data: { submissionId: "x" } }),
      "no_fields",
    ],
    [
      "a field without key",
      enc({
        eventType: "FORM_RESPONSE",
        data: { submissionId: "x", fields: [{ type: "INPUT_TEXT" }] },
      }),
      "bad_field",
    ],
  ];
  for (const [name, body, reason] of cases) {
    it(name, () => {
      expect(parseTally(body)).toEqual({ ok: false, reason });
    });
  }

  it("ignores an unknown field type instead of failing", () => {
    const b = structuredClone(tally.body);
    (b.data.fields as unknown[]).push({
      key: "question_new",
      label: "New",
      type: "SOMETHING_NEW",
      value: { a: 1 },
    });
    const r = parseTally(enc(b));
    expect(r.ok).toBe(true);
  });
});
