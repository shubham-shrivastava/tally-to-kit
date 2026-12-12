/**
 * Settings for the live suite and the end-to-end run. Every test that needs
 * one of these is skipped when it is missing, so `npm run test:live` is safe
 * to run anywhere and does nothing without credentials.
 */
import { describe } from "vitest";

export const live = {
  /** Staging Worker origin, e.g. https://tally-to-kit-staging.<subdomain>.workers.dev */
  stagingUrl: process.env.STAGING_URL ?? "",
  ciRunToken: process.env.CI_RUN_TOKEN ?? "",
  /** A separate Kit V4 API key, so a bug in our Kit client cannot make its own test pass. */
  kitObserverKey: process.env.KIT_OBSERVER_API_KEY ?? "",
  /** The staging connection used by the smoke test, and its signing secret. */
  connectionId: process.env.T2K_CONNECTION_ID ?? "",
  connectionSecret: process.env.T2K_CONNECTION_SECRET ?? "",
  /** Real mailbox for plus-addressed test subscribers, e.g. me@example.com -> me+t2k-<run>@example.com */
  testEmail: process.env.T2K_TEST_EMAIL ?? "",
  /** Name of a Kit tag the staging mapping always adds. */
  expectTagName: process.env.T2K_EXPECT_TAG ?? "",
  /** Public Tally form URL for the end-to-end run, e.g. https://tally.so/r/<formId> */
  tallyFormUrl: process.env.TALLY_FORM_URL ?? "",
  /** Kit sequence used by probe P10; it is paused and resumed by the probe. */
  probeSequenceId: process.env.T2K_PROBE_SEQUENCE_ID ?? "",
};

export const hasSmokeEnv = Boolean(
  live.stagingUrl &&
  live.ciRunToken &&
  live.kitObserverKey &&
  live.connectionId &&
  live.connectionSecret &&
  live.testEmail,
);
export const hasProbeEnv = Boolean(live.kitObserverKey && live.testEmail);
export const describeIf = (condition: boolean) =>
  condition ? describe : describe.skip;

/** Plus address for one run; Kit unsubscribes are permanent, so an address is never reused. */
export function runEmail(runId: string): string {
  const [user, domain] = live.testEmail.split("@");
  return `${user}+t2k-${runId}@${domain}`;
}

export function newRunId(): string {
  return `${new Date().toISOString().slice(0, 10)}-${(process.env.GITHUB_SHA ?? "local").slice(0, 7)}-${Math.floor(Math.random() * 1e6)}`;
}

/** Kit API v4 with the observer API key (X-Kit-Api-Key, never as a Bearer). */
export async function kit<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`https://api.kit.com${path}`, {
    method,
    headers: {
      "X-Kit-Api-Key": live.kitObserverKey,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json().catch(() => null)) as T,
  };
}

export async function pollUntil<T>(
  fn: () => Promise<T | null>,
  timeoutMs: number,
  everyMs = 5_000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** The staging test hook: the inbox row for this run, once it is settled. */
export async function waitForRun(
  runId: string,
  timeoutMs: number,
): Promise<{
  status: string;
  kit_subscriber_id: number;
  received_at: number;
  done_at: number;
}> {
  return pollUntil(async () => {
    const res = await fetch(`${live.stagingUrl}/api/test/runs/${runId}`, {
      headers: { Authorization: `Bearer ${live.ciRunToken}` },
    });
    if (res.status !== 200) return null;
    const row = (await res.json()) as {
      status: string;
      kit_subscriber_id: number;
      received_at: number;
      done_at: number;
    };
    return row.status === "done" ||
      row.status === "parked" ||
      row.status === "failed"
      ? row
      : null;
  }, timeoutMs);
}
