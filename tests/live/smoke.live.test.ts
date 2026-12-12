/**
 * Live smoke: one signed submission straight to the deployed Worker (no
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
  runEmail,
  waitForSubscriber,
  waitForTag,
} from "./live-env";

describeIf(hasSmokeEnv)("live smoke", () => {
  it("one submission becomes one Kit subscriber with the expected tag", async () => {
    const runId = newRunId();
    const email = runEmail(runId);
    const body = structuredClone(tally.body);
    body.eventId = crypto.randomUUID();
    body.data.submissionId = body.data.responseId = `smoke-${runId}`;
    for (const f of body.data.fields as Array<{
      key: string;
      type: string;
      value: unknown;
    }>)
      if (f.type === "INPUT_EMAIL")
        Object.assign(f, { key: live.emailKey, value: email });
    const raw = JSON.stringify(body);

    const res = await fetch(`${live.appUrl}/hooks/tally/${live.connectionId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Tally-Signature": createHmac("sha256", live.connectionSecret)
          .update(raw)
          .digest("base64"),
      },
      body: raw,
    });
    expect(res.status).toBe(200);

    const sub = await waitForSubscriber(email, 3 * 60_000);
    if (live.expectTagName) await waitForTag(sub.id, live.expectTagName);
    await kit("POST", `/v4/subscribers/${sub.id}/unsubscribe`, {});
  });
});
