/**
 * Nightly end-to-end: fill the real Tally form in headless Chromium, then
 * check Kit with the separate observer API key. Skipped unless the live
 * settings are present.
 */
import { expect, test } from "@playwright/test";
import {
  hasSmokeEnv,
  kit,
  live,
  newRunId,
  runEmail,
  waitForSubscriber,
  waitForTag,
} from "../live/live-env";

test.skip(!hasSmokeEnv || !live.tallyFormUrl, "live settings not present");

test("a real Tally submission becomes a Kit subscriber", async ({ page }) => {
  const email = runEmail(newRunId());
  await page.goto(live.tallyFormUrl);
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/first name/i).fill("Nightly");
  await page.getByRole("button", { name: /submit/i }).click();
  await expect(page.getByText(/thank/i)).toBeVisible({ timeout: 30_000 });

  const sub = await waitForSubscriber(email, 3 * 60_000);
  expect(sub.first_name).toBe("Nightly");
  if (live.expectTagName) await waitForTag(sub.id, live.expectTagName);
  await kit("POST", `/v4/subscribers/${sub.id}/unsubscribe`, {});
});
