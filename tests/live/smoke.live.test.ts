/**
 * Live smoke: one signed submission straight to the staging Worker (no
 * browser), then the result is read back from Kit with the observer API key.
 */
import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import tally from "../fixtures/tally/form-response-all-types.json";
import {
  describeIf,
  hasSmokeEnv,
  kit,
  live,
  newRunId,
  pollUntil,
  runEmail,
  waitForRun,
} from "./live-env";

describeIf(hasSmokeEnv)("live smoke through staging", () => {
  it("one submission becomes one Kit subscriber with the expected tag", async () => {
    const runId = newRunId();
    const email = runEmail(runId);
    const body = structuredClone(tally.body);
    body.eventId = crypto.randomUUID();
    body.data.submissionId = body.data.responseId = `smoke-${runId}`;
    body.data.createdAt = new Date().toISOString();
    for (const f of body.data.fields as Array<{ type: string; value: unknown }>)
      if (f.type === "INPUT_EMAIL") f.value = email;
    (body.data.fields as unknown[]).push({
      key: "question_run_id",
      label: "run_id",
      type: "HIDDEN_FIELDS",
      value: runId,
    });
    const raw = JSON.stringify(body);

    const res = await fetch(
      `${live.stagingUrl}/hooks/tally/${live.connectionId}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Tally-Signature": createHmac("sha256", live.connectionSecret)
            .update(raw)
            .digest("base64"),
        },
        body: raw,
      },
    );
    expect(res.status).toBe(200);

    const row = await waitForRun(runId, 3 * 60_000);
    expect(row.status).toBe("done");
    const sub = await kit<{ subscriber: { email_address: string } }>(
      "GET",
      `/v4/subscribers/${row.kit_subscriber_id}`,
    );
    expect(sub.body.subscriber.email_address.toLowerCase()).toBe(
      email.toLowerCase(),
    );
    if (live.expectTagName) {
      // Consistency of the per-subscriber tag list is not documented: poll it.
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
    await kit(
      "POST",
      `/v4/subscribers/${row.kit_subscriber_id}/unsubscribe`,
      {},
    );
  });
});
