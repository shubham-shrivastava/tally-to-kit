/**
 * Probes for Kit behaviour the docs leave open (build plan section 4.3). Each
 * prints what Kit really did so the matching fixture can be recorded; the code
 * already handles every documented outcome. They create subscribers in the
 * observer's account, so each run uses fresh plus addresses.
 */
import { expect, it } from "vitest";
import {
  describeIf,
  hasProbeEnv,
  kit,
  live,
  newRunId,
  runEmail,
} from "./live-env";

describeIf(hasProbeEnv)("Kit probes (observer API key)", () => {
  it("P1: upsert with an unknown custom field key: 422 error, or 2xx with a warnings array?", async () => {
    const res = await kit<{ warnings?: string[] }>("POST", "/v4/subscribers", {
      email_address: runEmail(`p1-${newRunId()}`),
      fields: { t2k_no_such_key: "x" },
    });
    console.log("P1", JSON.stringify(res));
    expect(res.status === 422 || Array.isArray(res.body.warnings)).toBe(true);
  });

  it("P2: does the upsert apply fields to an existing subscriber?", async () => {
    const fields = await kit<{ custom_fields: Array<{ key: string }> }>(
      "GET",
      "/v4/custom_fields?per_page=1000",
    );
    const key = fields.body.custom_fields[0]?.key;
    if (!key) return console.log("P2 skipped: the account has no custom field");
    const email = runEmail(`p2-${newRunId()}`);
    await kit("POST", "/v4/subscribers", {
      email_address: email,
      fields: { [key]: "first" },
    });
    const second = await kit<{
      subscriber: { id: number; fields: Record<string, string> };
    }>("POST", "/v4/subscribers", {
      email_address: email,
      fields: { [key]: "second" },
    });
    const read = await kit<{ subscriber: { fields: Record<string, string> } }>(
      "GET",
      `/v4/subscribers/${second.body.subscriber.id}`,
    );
    console.log(
      "P2",
      JSON.stringify({
        status: second.status,
        echoed: second.body.subscriber.fields[key],
        stored: read.body.subscriber.fields[key],
      }),
    );
    await kit(
      "POST",
      `/v4/subscribers/${second.body.subscriber.id}/unsubscribe`,
      {},
    );
  });

  it("P3: repeating a tag add returns 200 and changes nothing", async () => {
    const email = runEmail(`p3-${newRunId()}`);
    const sub = await kit<{ subscriber: { id: number } }>(
      "POST",
      "/v4/subscribers",
      { email_address: email },
    );
    const tag = await kit<{ tag: { id: number } }>("POST", "/v4/tags", {
      name: "t2k-test-probe",
    });
    const first = await kit(
      "POST",
      `/v4/tags/${tag.body.tag.id}/subscribers/${sub.body.subscriber.id}`,
      {},
    );
    const again = await kit(
      "POST",
      `/v4/tags/${tag.body.tag.id}/subscribers/${sub.body.subscriber.id}`,
      {},
    );
    console.log("P3", first.status, again.status);
    expect(again.status).toBe(200);
    await kit(
      "POST",
      `/v4/subscribers/${sub.body.subscriber.id}/unsubscribe`,
      {},
    );
  });

  it.skipIf(!live.probeSequenceId)(
    "P10: adding by id to an inactive sequence",
    async () => {
      const id = live.probeSequenceId;
      const sub = await kit<{ subscriber: { id: number } }>(
        "POST",
        "/v4/subscribers",
        { email_address: runEmail(`p10-${newRunId()}`) },
      );
      await kit("PUT", `/v4/sequences/${id}`, { active: false });
      const res = await kit(
        "POST",
        `/v4/sequences/${id}/subscribers/${sub.body.subscriber.id}`,
        {},
      );
      await kit("PUT", `/v4/sequences/${id}`, { active: true });
      console.log("P10", JSON.stringify(res));
      await kit(
        "POST",
        `/v4/subscribers/${sub.body.subscriber.id}/unsubscribe`,
        {},
      );
    },
  );

  // Need the app's OAuth tokens, a real Tally form or a lapsed plan; run by hand (README, "Probes").
  it.todo("P4: inactive subscriber added to a double opt-in form");
  it.todo("P5: bulk tag failures shape for a deleted tag (OAuth only)");
  it.todo("P6: does a secure app also accept code_challenge?");
  it.todo(
    "P7: second authorization: auto-approve, and is the old pair revoked?",
  );
  it.todo("P8: exact 401 bodies for a bad token and for a lapsed plan");
  it.todo(
    "P9: refresh token lifetime and expires_in on real responses; client_secret on refresh",
  );
  it.todo("P11: does a PUT without first_name clear the first name?");
  it.todo("T2: does a Tally retry keep eventId?");
  it.todo("T3: does editing a Tally response re-fire the webhook?");
  it.todo("T5: are Tally field keys stable after renaming a question?");
  it.todo("T6: shape of a single consent checkbox in a real delivery");
});
