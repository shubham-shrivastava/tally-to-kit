import { describe, expect, it } from "vitest";
import { emailHash, keyringFromEnv, open, randomId, seal, timingSafeEqualStr } from "../../src/core/crypto";
import { signValue, verifyValue } from "../../src/core/http";
import { testControls } from "../../src/core/runtime";

const K1 = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const K2 = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

describe("AES-GCM envelopes", () => {
  it("round-trips", async () => {
    const ring = keyringFromEnv({ TOKEN_KEK_V1: K1 });
    const env = await seal(ring, "hello", "account:1");
    expect(env.startsWith("v1.")).toBe(true);
    expect(await open(ring, env, "account:1")).toBe("hello");
  });

  it("fails to open with the wrong additional data (a blob moved to another account)", async () => {
    const ring = keyringFromEnv({ TOKEN_KEK_V1: K1 });
    const env = await seal(ring, "hello", "account:1");
    await expect(open(ring, env, "account:2")).rejects.toThrow();
  });

  it("fails to open a tampered ciphertext", async () => {
    const ring = keyringFromEnv({ TOKEN_KEK_V1: K1 });
    const env = await seal(ring, "hello", "a");
    const parts = env.split(".");
    const ct = atob(parts[2]!);
    const flipped = String.fromCharCode(ct.charCodeAt(0) ^ 1) + ct.slice(1);
    await expect(open(ring, `${parts[0]}.${parts[1]}.${btoa(flipped)}`, "a")).rejects.toThrow();
  });

  it("key rotation: new blobs use the current key, old blobs still open", async () => {
    const old = keyringFromEnv({ TOKEN_KEK_V1: K1 });
    const oldBlob = await seal(old, "legacy", "a");
    const rotated = keyringFromEnv({ TOKEN_KEK_V1: K1, TOKEN_KEK_V2: K2, TOKEN_KEK_CURRENT: "2" });
    expect(await open(rotated, oldBlob, "a")).toBe("legacy");
    expect((await seal(rotated, "new", "a")).startsWith("v2.")).toBe(true);
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => keyringFromEnv({ TOKEN_KEK_V1: btoa("short") })).toThrow(/32 bytes/);
  });
});

describe("helpers", () => {
  it("random ids are 128-bit base32 and distinct", () => {
    const a = randomId(16);
    expect(a).toMatch(/^[a-z2-7]{26}$/);
    expect(new Set(Array.from({ length: 200 }, () => randomId(16))).size).toBe(200);
  });

  it("constant-time compare", () => {
    expect(timingSafeEqualStr("abc", "abc")).toBe(true);
    expect(timingSafeEqualStr("abc", "abd")).toBe(false);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false);
  });

  it("email hash ignores case and surrounding space, depends on the pepper", async () => {
    expect(await emailHash("p", " Alice@Example.com ")).toBe(await emailHash("p", "alice@example.com"));
    expect(await emailHash("p", "alice@example.com")).not.toBe(await emailHash("q", "alice@example.com"));
  });

  it("signed cookies reject tampering and expiry", async () => {
    const v = await signValue("s", { a: 1, exp: Date.now() + 60_000 });
    expect(await verifyValue("s", v)).toMatchObject({ a: 1 });
    expect(await verifyValue("other", v)).toBeNull();
    const [body, mac] = v.split(".");
    expect(await verifyValue("s", `${body}x.${mac}`)).toBeNull();
    testControls.advance(120_000);
    expect(await verifyValue("s", v)).toBeNull();
  });
});
