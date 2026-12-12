/**
 * Settings for the live suite and the end-to-end run. Every test that needs
 * one of these is skipped when it is missing, so `npm run test:live` is safe
 * to run anywhere and does nothing without credentials.
 */
import { describe } from "vitest";

export const live = {
  /** The deployed Worker, e.g. https://tally-to-kit.<subdomain>.workers.dev */
  appUrl: process.env.T2K_URL ?? "",
  /** A separate Kit V4 API key, so a bug in our Kit client cannot make its own test pass. */
  kitObserverKey: process.env.KIT_OBSERVER_API_KEY ?? "",
  /** The connected Tally form used by the smoke test, and its signing secret. */
  connectionId: process.env.T2K_CONNECTION_ID ?? "",
  connectionSecret: process.env.T2K_CONNECTION_SECRET ?? "",
  /** The form's real email question key (as in the mapping), so the signed submission matches it. */
  emailKey: process.env.T2K_EMAIL_KEY ?? "",
  /** Real mailbox for plus-addressed test subscribers, e.g. me@example.com -> me+t2k-<run>@example.com */
  testEmail: process.env.T2K_TEST_EMAIL ?? "",
  /** Name of a Kit tag that form's mapping always adds. */
  expectTagName: process.env.T2K_EXPECT_TAG ?? "",
  /** Public Tally form URL for the end-to-end run, e.g. https://tally.so/r/<formId> */
  tallyFormUrl: process.env.TALLY_FORM_URL ?? "",
  /** Kit sequence used by probe P10; it is paused and resumed by the probe. */
  probeSequenceId: process.env.T2K_PROBE_SEQUENCE_ID ?? "",
};

export const hasSmokeEnv = Boolean(
  live.appUrl &&
  live.kitObserverKey &&
  live.connectionId &&
  live.connectionSecret &&
  live.emailKey &&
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

/** Polls Kit (with the observer key) until a subscriber with this email exists. */
export async function waitForSubscriber(
  email: string,
  timeoutMs: number,
): Promise<{ id: number; email_address: string; first_name: string | null }> {
  return pollUntil(async () => {
    const res = await kit<{
      subscribers: Array<{
        id: number;
        email_address: string;
        first_name: string | null;
      }>;
    }>("GET", `/v4/subscribers?email_address=${encodeURIComponent(email)}`);
    return res.body?.subscribers?.[0] ?? null;
  }, timeoutMs);
}

/** Polls until the subscriber carries the tag. Kit does not document how fast the tag list updates. */
export async function waitForTag(subscriberId: number, tagName: string) {
  await pollUntil(async () => {
    const tags = await kit<{ tags: Array<{ name: string }> }>(
      "GET",
      `/v4/subscribers/${subscriberId}/tags`,
    );
    return tags.body.tags.some((t) => t.name === tagName) ? true : null;
  }, 6 * 60_000);
}
