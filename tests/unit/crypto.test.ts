import { describe, expect, it } from "vitest";
import { open, seal } from "../../src/crypto";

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
