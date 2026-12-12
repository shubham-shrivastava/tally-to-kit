/**
 * Signature checks against known-answer vectors computed outside the app
 * (scripts/build-synthetic-fixtures.mjs, node:crypto).
 */
import { describe, expect, it } from "vitest";
import kitDelivery from "../fixtures/kit/webhook-delivery-tag-deleted.json";
import tally from "../fixtures/tally/form-response-all-types.json";
import { verifyKitSignature } from "../../src/routes/kit-webhook";
import { verifyTallySignature } from "../../src/sources/tally/verify";

const enc = (s: string) => new TextEncoder().encode(s);
const h = (sig?: string) => new Headers(sig === undefined ? {} : { "Tally-Signature": sig });

describe("Tally-Signature (base64 HMAC-SHA256 of the raw body)", () => {
  it("accepts the known-answer vector", async () => {
    expect(await verifyTallySignature(enc(tally.rawBody), h(tally.signature), tally.secret, true)).toEqual({ ok: true });
  });
  it("rejects a tampered body", async () => {
    const tampered = tally.rawBody.replace("alice@example.com", "mallory@example.com");
    expect(await verifyTallySignature(enc(tampered), h(tally.signature), tally.secret, true)).toEqual({ ok: false, reason: "bad_signature" });
  });
  it("rejects a re-serialised body (whitespace changed), because we sign raw bytes", async () => {
    const pretty = JSON.stringify(JSON.parse(tally.rawBody), null, 2);
    expect((await verifyTallySignature(enc(pretty), h(tally.signature), tally.secret, true)).ok).toBe(false);
  });
  it("rejects the wrong secret", async () => {
    expect(await verifyTallySignature(enc(tally.rawBody), h(tally.signature), "not-the-secret", true)).toEqual({ ok: false, reason: "bad_signature" });
  });
  it("rejects a missing header when signatures are required", async () => {
    expect(await verifyTallySignature(enc(tally.rawBody), h(), tally.secret, true)).toEqual({ ok: false, reason: "missing_signature" });
  });
  it("rejects when signatures are required but no secret is configured", async () => {
    expect(await verifyTallySignature(enc(tally.rawBody), h(tally.signature), null, true)).toEqual({ ok: false, reason: "no_secret" });
  });
  it("still checks a header that is present when signatures are optional", async () => {
    expect((await verifyTallySignature(enc(tally.rawBody), h("AAAA"), tally.secret, false)).ok).toBe(false);
    expect((await verifyTallySignature(enc(tally.rawBody), h(), tally.secret, false)).ok).toBe(true);
  });
  it("works on non-UTF-8 bytes without throwing", async () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x41]);
    expect((await verifyTallySignature(bytes, h(tally.signature), tally.secret, true)).ok).toBe(false);
  });
});

describe("X-Kit-Signature (t=..,v1=hex HMAC of `{t}.{raw}`)", () => {
  const raw = enc(kitDelivery.rawBody);
  const t = kitDelivery.t;
  const v1 = kitDelivery.signatureHeader.split("v1=")[1]!;

  it("accepts the known-answer vector", async () => {
    expect(await verifyKitSignature(raw, kitDelivery.signatureHeader, kitDelivery.secret, t + 10)).toBe(true);
  });
  it("rejects a timestamp outside 5 minutes (replay)", async () => {
    expect(await verifyKitSignature(raw, kitDelivery.signatureHeader, kitDelivery.secret, t + 301)).toBe(false);
    expect(await verifyKitSignature(raw, kitDelivery.signatureHeader, kitDelivery.secret, t - 301)).toBe(false);
  });
  it("accepts when any of two v1 values matches (secret rotation)", async () => {
    expect(await verifyKitSignature(raw, `t=${t},v1=${"0".repeat(64)},v1=${v1}`, kitDelivery.secret, t)).toBe(true);
    expect(await verifyKitSignature(raw, `t=${t},v1=${v1},v1=${"0".repeat(64)}`, kitDelivery.secret, t)).toBe(true);
  });
  it("accepts upper-case hex", async () => {
    expect(await verifyKitSignature(raw, `t=${t},v1=${v1.toUpperCase()}`, kitDelivery.secret, t)).toBe(true);
  });
  it("rejects a tampered body, a wrong secret, a missing header and a missing t", async () => {
    expect(await verifyKitSignature(enc(kitDelivery.rawBody + " "), kitDelivery.signatureHeader, kitDelivery.secret, t)).toBe(false);
    expect(await verifyKitSignature(raw, kitDelivery.signatureHeader, "wrong", t)).toBe(false);
    expect(await verifyKitSignature(raw, null, kitDelivery.secret, t)).toBe(false);
    expect(await verifyKitSignature(raw, `v1=${v1}`, kitDelivery.secret, t)).toBe(false);
  });
});
