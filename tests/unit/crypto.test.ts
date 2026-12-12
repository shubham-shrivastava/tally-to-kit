import { describe, expect, it } from "vitest";
import {
  emailHash,
  open,
  randomToken,
  safeEqual,
  seal,
} from "../../src/core/crypto";

const KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const OTHER_KEY = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

describe("AES-GCM seal and open", () => {
  it("round-trips", async () => {
    expect(
      await open(KEY, await seal(KEY, "hello", "account:1"), "account:1"),
    ).toBe("hello");
  });

  it("fails with another context (a blob moved to another account)", async () => {
    await expect(
      open(KEY, await seal(KEY, "hello", "account:1"), "account:2"),
    ).rejects.toThrow();
  });

  it("fails with another key", async () => {
    await expect(
      open(OTHER_KEY, await seal(KEY, "hello", "a"), "a"),
    ).rejects.toThrow();
  });

  it("fails on a tampered ciphertext", async () => {
    const [iv, ciphertext] = (await seal(KEY, "hello", "a")).split(".");
    const bytes = Uint8Array.fromBase64(ciphertext!);
    bytes[0]! ^= 1;
    await expect(open(KEY, `${iv}.${bytes.toBase64()}`, "a")).rejects.toThrow();
  });
});

describe("helpers", () => {
  it("random tokens are 128-bit hex and distinct", () => {
    expect(randomToken()).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(Array.from({ length: 200 }, () => randomToken())).size).toBe(
      200,
    );
  });

  it("safeEqual", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });

  it("email hash ignores case and surrounding space, and depends on the pepper", async () => {
    expect(await emailHash("p", " Alice@Example.com ")).toBe(
      await emailHash("p", "alice@example.com"),
    );
    expect(await emailHash("p", "alice@example.com")).not.toBe(
      await emailHash("q", "alice@example.com"),
    );
  });
});
