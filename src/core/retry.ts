/**
 * Retry and park rules (build plan 3.5).
 */
import { random } from "./runtime";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

/** Backoff for Retryable errors (5xx, network, timeout, 413): 30 s, 2 m, 10 m, 1 h, 6 h, then every 12 h. */
export const RETRY_SCHEDULE_MS = [
  30 * SEC,
  2 * MIN,
  10 * MIN,
  1 * HOUR,
  6 * HOUR,
] as const;
export const RETRY_STEADY_MS = 12 * HOUR;
/** After this long since the first attempt a Retryable row becomes `failed`. */
export const RETRY_GIVE_UP_MS = 72 * HOUR;
/** Jitter is +/- this fraction of the delay. */
export const JITTER = 0.1;

/** Base delay before attempt n+1, where `attempts` is the number of failed attempts so far (>= 1). */
export function retryBaseDelay(attempts: number): number {
  const i = Math.max(1, attempts) - 1;
  return i < RETRY_SCHEDULE_MS.length ? RETRY_SCHEDULE_MS[i]! : RETRY_STEADY_MS;
}

export function withJitter(ms: number): number {
  return Math.round(ms * (1 - JITTER + 2 * JITTER * random()));
}

export interface RetryDecision {
  giveUp: boolean;
  nextAttemptAt: number;
}

export function nextRetry(
  attempts: number,
  firstAttemptAt: number,
  nowMs: number,
): RetryDecision {
  const next = nowMs + withJitter(retryBaseDelay(attempts));
  if (next - firstAttemptAt > RETRY_GIVE_UP_MS)
    return { giveUp: true, nextAttemptAt: next };
  return { giveUp: false, nextAttemptAt: next };
}

/**
 * Kit 429 handling. Kit sends no Retry-After and says "A wait of up to 60
 * seconds resets the limit", then exponential backoff. 60 s, 2 m, 4 m, 8 m,
 * capped at 15 m; jitter only adds time, so the first wait is never under 60 s.
 */
export const RATE_LIMIT_FIRST_MS = 60 * SEC;
export const RATE_LIMIT_CAP_MS = 15 * MIN;

export function rateLimitDelay(consecutive429s: number): number {
  const base = Math.min(
    RATE_LIMIT_FIRST_MS * 2 ** Math.max(0, consecutive429s - 1),
    RATE_LIMIT_CAP_MS,
  );
  return base + Math.round(base * JITTER * random());
}

/** Our own budget per account, under Kit's 600 per 60 s per OAuth token. */
export const BUCKET_LIMIT = 500;
export const BUCKET_WINDOW_MS = 60 * SEC;

/** How long a leased inbox row is owned before another processor may take it. */
export const LEASE_MS = 120 * SEC;
/** Rows processed per alarm run; keeps one run under the Free plan's 50 subrequests and 50 D1 queries. */
export const BATCH_SIZE = 5;
/** Refresh the access token this long before it expires. */
export const REFRESH_SKEW_MS = 5 * MIN;
/** How often a plan-lapsed account is re-checked. */
export const PLAN_RECHECK_MS = 6 * HOUR;
