/**
 * Tally signature and payload parsing. The signature vector in the fixture
 * was computed outside the app with node:crypto.
 */
import { describe, expect, it } from "vitest";
import tally from "../fixtures/tally/form-response-all-types.json";
import {
  answersHash,
  isPerOptionCheckbox,
  parseTally,
  verifyTallySignature,
} from "../../src/tally";

const bytes = (s: string) => new TextEncoder().encode(s).buffer;

describe("Tally-Signature (base64 HMAC-SHA256 of the body)", () => {
  const verify = (body: string, header: string | undefined, secret: string) =>
    verifyTallySignature(bytes(body), header, secret);

  it("accepts the known-answer vector", async () => {
    expect(await verify(tally.rawBody, tally.signature, tally.secret)).toBe(
      true,
    );
  });

  it("rejects a tampered body, a re-serialised body and the wrong secret", async () => {
    const tampered = tally.rawBody.replace("alice@", "mallory@");
    const pretty = JSON.stringify(JSON.parse(tally.rawBody), null, 2);
    expect(await verify(tampered, tally.signature, tally.secret)).toBe(false);
    expect(await verify(pretty, tally.signature, tally.secret)).toBe(false);
    expect(await verify(tally.rawBody, tally.signature, "wrong")).toBe(false);
  });

  it("rejects a missing or non-base64 header", async () => {
    expect(await verify(tally.rawBody, undefined, tally.secret)).toBe(false);
    expect(await verify(tally.rawBody, "%%%", tally.secret)).toBe(false);
  });
});

describe("parseTally", () => {
  it("reads the documented example with every field type", () => {
    const sub = parseTally(tally.rawBody)!;
    expect(sub.submissionId).toBe("2wgx4n");
    expect(sub.formId).toBe("VwbNEw");
    expect(sub.fields).toHaveLength(tally.body.data.fields.length);
    const choice = sub.fields.find((f) => f.type === "MULTIPLE_CHOICE");
    expect(choice?.options?.[0]).toEqual({
      id: "ec321dc4-b50d-4270-8df0-0e38c898762a",
      text: "Not started",
    });
  });

  it("returns null for anything that is not a form response", () => {
    for (const body of [
      "{nope",
      "[]",
      JSON.stringify({ ...tally.body, eventType: "OTHER" }),
      JSON.stringify({ eventType: "FORM_RESPONSE" }),
      JSON.stringify({ eventType: "FORM_RESPONSE", data: { fields: [] } }),
      JSON.stringify({
        eventType: "FORM_RESPONSE",
        data: { submissionId: "x" },
      }),
      JSON.stringify({
        eventType: "FORM_RESPONSE",
        data: { submissionId: "x", fields: [{ type: "INPUT_TEXT" }] },
      }),
    ])
      expect(parseTally(body), body).toBeNull();
  });

  it("accepts an unknown field type", () => {
    const b = structuredClone(tally.body);
    (b.data.fields as unknown[]).push({
      key: "question_new",
      label: "New",
      type: "SOMETHING_NEW",
      value: { a: 1 },
    });
    expect(parseTally(JSON.stringify(b))).not.toBeNull();
  });
});

describe("answersHash", () => {
  it("ignores the eventId and signed PDF links, so a Tally retry hashes the same", async () => {
    const b = structuredClone(tally.body);
    b.eventId = "another-event";
    b.data.submissionPdfUrl = "https://api.tally.so/other";
    const original = parseTally(tally.rawBody)!;
    const resent = parseTally(JSON.stringify(b))!;
    expect(await answersHash(resent)).toBe(await answersHash(original));
    resent.fields[0]!.value = "changed";
    expect(await answersHash(resent)).not.toBe(await answersHash(original));
  });
});

describe("isPerOptionCheckbox", () => {
  it("tells the per-option copies from the question itself", () => {
    const fields = parseTally(tally.rawBody)!.fields;
    const checkboxes = fields.filter((f) => f.type === "CHECKBOXES");
    expect(checkboxes.map((f) => isPerOptionCheckbox(f, fields))).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });
});
