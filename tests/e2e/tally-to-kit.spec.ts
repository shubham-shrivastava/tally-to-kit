/**
 * Nightly end-to-end: fill the real Tally form in headless Chromium, wait for
 * staging to deliver it, then check Kit with the separate observer API key.
 * Skipped unless the live settings are present.
 *
 * TODO(probe T4): the first real run shows whether headless submissions meet
 * a bot check, and pins the field labels used below to the real test form.
 * TODO(probe T1): this run is also the first real check that Tally's
 * signature matches the raw body: a `done` row means it does.
 */
import { expect, test } from "@playwright/test";
import {
  hasSmokeEnv,
  kit,
  live,
  newRunId,
  pollUntil,
  runEmail,
  waitForRun,
} from "../live/live-env";

test.skip(!hasSmokeEnv || !live.tallyFormUrl, "live settings not present");

test("a real Tally submission becomes a Kit subscriber", async ({ page }) => {
  const runId = newRunId();
  const email = runEmail(runId);
  const started = Date.now();

  await page.goto(
    `${live.tallyFormUrl}?utm_source=nightly&run_id=${encodeURIComponent(runId)}`,
  );
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/first name/i).fill("Nightly");
  await page.getByRole("button", { name: /submit/i }).click();
  await expect(page.getByText(/thank/i)).toBeVisible({ timeout: 30_000 });
  const submittedAt = Date.now();

  const row = await waitForRun(runId, 3 * 60_000);
  expect(row.status).toBe("done");
  const sub = await kit<{
    subscriber: { email_address: string; first_name: string };
  }>("GET", `/v4/subscribers/${row.kit_subscriber_id}`);
  expect(sub.body.subscriber.email_address.toLowerCase()).toBe(
    email.toLowerCase(),
  );
  expect(sub.body.subscriber.first_name).toBe("Nightly");
  if (live.expectTagName) {
    await pollUntil(async () => {
      const tags = await kit<{ tags: Array<{ name: string }> }>(
        "GET",
        `/v4/subscribers/${row.kit_subscriber_id}/tags`,
      );
      return tags.body.tags.some((t) => t.name === live.expectTagName)
        ? true
        : null;
    }, 6 * 60_000);
  }
  console.log(
    JSON.stringify({
      runId,
      submitToDeliveryMs: row.received_at - submittedAt,
      deliveryToKitMs: row.done_at - row.received_at,
      totalMs: Date.now() - started,
    }),
  );
  await kit("POST", `/v4/subscribers/${row.kit_subscriber_id}/unsubscribe`, {});
});
