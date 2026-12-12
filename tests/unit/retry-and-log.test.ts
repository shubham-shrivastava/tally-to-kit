import { describe, expect, it } from "vitest";
import { buildRecord, log, setLogSink } from "../../src/core/log";
import {
  JITTER,
  RATE_LIMIT_CAP_MS,
  RATE_LIMIT_FIRST_MS,
  RETRY_GIVE_UP_MS,
  nextRetry,
  rateLimitDelay,
  retryBaseDelay,
  withJitter,
} from "../../src/core/retry";
import { testControls } from "../../src/core/runtime";
import { classifyStatus } from "../../src/core/kit-client";

describe("retry schedule", () => {
  it("is 30 s, 2 m, 10 m, 1 h, 6 h, then 12 h, monotonic", () => {
    const d = [1, 2, 3, 4, 5, 6, 7].map(retryBaseDelay);
    expect(d).toEqual([
      30_000, 120_000, 600_000, 3_600_000, 21_600_000, 43_200_000, 43_200_000,
    ]);
    for (let i = 1; i < d.length; i++)
      expect(d[i]!).toBeGreaterThanOrEqual(d[i - 1]!);
  });

  it("jitter stays within +/-10%", () => {
    testControls.setRandom(() => 0);
    expect(withJitter(1000)).toBe(1000 * (1 - JITTER));
    testControls.setRandom(() => 0.999999);
    expect(withJitter(1000)).toBeLessThanOrEqual(1000 * (1 + JITTER));
  });

  it("gives up after 72 h since the first attempt", () => {
    testControls.setRandom(() => 0.5);
    const first = 0;
    expect(nextRetry(8, first, RETRY_GIVE_UP_MS - 13 * 3600_000).giveUp).toBe(
      false,
    );
    expect(nextRetry(9, first, RETRY_GIVE_UP_MS - 1000).giveUp).toBe(true);
  });
});

describe("429 backoff (no Retry-After from Kit)", () => {
  it("first wait is at least 60 s, then doubles, capped at 15 min plus jitter", () => {
    testControls.setRandom(() => 0);
    expect(rateLimitDelay(1)).toBe(RATE_LIMIT_FIRST_MS);
    expect(rateLimitDelay(2)).toBe(120_000);
    expect(rateLimitDelay(3)).toBe(240_000);
    expect(rateLimitDelay(10)).toBe(RATE_LIMIT_CAP_MS);
    testControls.setRandom(() => 0.999);
    expect(rateLimitDelay(1)).toBeGreaterThan(RATE_LIMIT_FIRST_MS);
    expect(rateLimitDelay(1)).toBeLessThanOrEqual(
      RATE_LIMIT_FIRST_MS * (1 + JITTER),
    );
  });
});

describe("status classifier (build plan 3.5)", () => {
  it.each([
    [200, "ok"],
    [201, "ok"],
    [202, "ok"],
    [429, "RateLimited"],
    [500, "Retryable"],
    [502, "Retryable"],
    [503, "Retryable"],
    [504, "Retryable"],
    [413, "Retryable"],
    [401, "AccessDenied"],
    [404, "caller"],
    [422, "caller"],
    [400, "caller"],
  ])("%i -> %s", (status, cls) => {
    expect(classifyStatus(status)).toBe(cls);
  });
});

describe("logger allowlist", () => {
  it("drops keys not on the list and redacts unsafe values", () => {
    const rec = buildRecord("info", "x", {
      account_id: 1,
      email: "alice@example.com",
      token: "Bearer abc",
      reason: "alice@example.com",
      step: "upsert",
      route: "https://api.tally.so/forms/x/pdf?accessToken=SECRET",
    });
    expect(rec.email).toBeUndefined();
    expect(rec.token).toBeUndefined();
    expect(rec.reason).toBe("[redacted]");
    expect(rec.route).toBe("[redacted]");
    expect(rec.step).toBe("upsert");
    expect(rec.account_id).toBe(1);
  });

  it("emits one JSON line", () => {
    const lines: string[] = [];
    const restore = setLogSink((l) => lines.push(l));
    log("warn", "row_error", { account_id: 1, error_class: "Retryable" });
    restore();
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "warn",
      kind: "row_error",
      account_id: 1,
      error_class: "Retryable",
    });
  });
});
