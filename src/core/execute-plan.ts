/**
 * Runs one KitPlan against Kit: upsert, fields, tags, sequence, form.
 * Every step is idempotent, so a plan cut short by a 429 or a 5xx is simply
 * run again from the top.
 */
import {
  KitApi,
  KitError,
  classifyStatus,
  parseBulkTagFailures,
  parseErrors,
  parseSubscriber,
  parseWarnings,
  type KitResponse,
} from "./kit-client";
import { KIT_SYNC_FIELD_CHUNK, chunk, type WritePlan } from "./mapping";

/** Above this many tags one bulk call is cheaper than single calls (build plan 3.11). */
export const BULK_TAG_THRESHOLD = 3;

export interface ExecuteOptions {
  /**
   * Set when a newer submission for this person was already applied: skip the
   * upsert and field writes (they would overwrite newer values) and only add
   * tags, sequence and form, which are additive (build plan 3.7).
   */
  staleSubscriberId: number | null;
  /** Sent as the form `referrer`, which the schema marks required. */
  referrer: string;
}

export interface ExecuteResult {
  subscriberId: number;
  subscriberState: string;
  fieldsSkippedAsStale: boolean;
  steps: string[];
}

export async function executePlan(
  kit: KitApi,
  plan: WritePlan,
  opts: ExecuteOptions,
): Promise<ExecuteResult> {
  const steps: string[] = [];
  let subscriberId: number;
  let subscriberState = "unknown";
  let fieldsSkippedAsStale = false;

  if (opts.staleSubscriberId !== null) {
    subscriberId = opts.staleSubscriberId;
    fieldsSkippedAsStale = true;
    steps.push("stale_fields_skipped");
  } else {
    const r = await writeSubscriber(kit, plan, steps);
    subscriberId = r.id;
    subscriberState = r.state;
  }

  // Tags
  if (plan.tagIds.length > BULK_TAG_THRESHOLD) {
    const res = await kit.bulkTag(
      plan.tagIds.map((tag_id) => ({ tag_id, subscriber_id: subscriberId })),
    );
    expectOk(res, "bulk_tag");
    if (res.status === 202) {
      // Over 100 taggings Kit goes async; we never send more than our mapping's tag count.
      steps.push("bulk_tag_async");
    }
    // A deleted tag is not a 404 here: the call is 200 with a failures array
    // ("Tag does not exist"). Parse it, or a broken mapping looks green.
    const failures = parseBulkTagFailures(res.json);
    if (failures.length) {
      const tag = failures.find((f) => f.tagId !== null)?.tagId;
      throw new KitError(
        "MappingBroken",
        `tag:${tag ?? "unknown"}:${failures[0]!.errors.join("|") || "failure"}`,
        res.status,
      );
    }
    steps.push(`bulk_tag:${plan.tagIds.length}`);
  } else {
    for (const tagId of plan.tagIds) {
      const res = await kit.tagSubscriber(tagId, subscriberId);
      if (res.status === 404)
        throw new KitError("MappingBroken", `tag:${tagId}`, 404);
      expectOk(res, "tag");
      steps.push(`tag:${res.status}`);
    }
  }

  // Sequence
  if (plan.sequenceId !== null) {
    const res = await kit.addToSequence(plan.sequenceId, subscriberId);
    if (res.status === 404)
      throw new KitError("MappingBroken", `sequence:${plan.sequenceId}`, 404);
    // TODO(probe P10): what the by-id add returns for an inactive sequence is
    // not documented (the 422 is documented only on the by-email add). A 422
    // here is treated as the sequence being unusable; a silent 2xx would not
    // be caught, which the probe settles.
    if (res.status === 422)
      throw new KitError(
        "MappingBroken",
        `sequence_inactive:${plan.sequenceId}`,
        422,
      );
    expectOk(res, "sequence");
    steps.push(`sequence:${res.status}`);
  }

  // Form
  if (plan.formId !== null) {
    const res = await kit.addToForm(plan.formId, subscriberId, opts.referrer);
    if (res.status === 404)
      throw new KitError("MappingBroken", `form:${plan.formId}`, 404);
    // Since 12 Oct 2026 archived, deleted or restricted forms return 422 and create nothing.
    if (res.status === 422)
      throw new KitError(
        "MappingBroken",
        `form_unavailable:${plan.formId}`,
        422,
      );
    expectOk(res, "form");
    steps.push(`form:${res.status}`);
  }

  return { subscriberId, subscriberState, fieldsSkippedAsStale, steps };
}

async function writeSubscriber(
  kit: KitApi,
  plan: WritePlan,
  steps: string[],
): Promise<{ id: number; state: string }> {
  const chunks = chunk(plan.fields, KIT_SYNC_FIELD_CHUNK);
  const first = chunks[0] ?? [];
  const res = await kit.upsertSubscriber({
    email: plan.email,
    firstName: plan.firstName,
    fields: Object.fromEntries(first),
  });
  await checkWrite(kit, res, plan, "upsert");
  const sub = parseSubscriber(res.json);
  if (!sub)
    throw new KitError(
      "Retryable",
      `upsert returned ${res.status} without a subscriber`,
      res.status,
    );
  steps.push(`upsert:${res.status}`);

  // TODO(probe P2): whether the upsert applies `fields` to an existing
  // subscriber (the 200 path) is not documented. Instead of guessing we compare
  // what Kit says it stored with what we sent, and PUT only on a mismatch. This
  // is correct under either outcome of the probe.
  if (first.length && !fieldsMatch(sub.fields, first)) {
    const put = await kit.updateSubscriber(sub.id, {
      email: plan.email,
      firstName: plan.firstName,
      fields: Object.fromEntries(first),
    });
    await checkWrite(kit, put, plan, "put");
    steps.push(`put:${put.status}`);
  }
  for (const rest of chunks.slice(1)) {
    const put = await kit.updateSubscriber(sub.id, {
      email: plan.email,
      firstName: plan.firstName,
      fields: Object.fromEntries(rest),
    });
    await checkWrite(kit, put, plan, "put");
    steps.push(`put:${put.status}`);
  }
  return { id: sub.id, state: sub.state };
}

/**
 * Kit's docs say two things about an unknown custom field key: the summary
 * says it "returns an error", the schema says it is "ignored and reported in
 * the response `warnings` array".
 * TODO(probe P1): settle which one is real. Until then both are handled the
 * same way: the row is parked as MappingBroken, never reported green.
 */
async function checkWrite(
  kit: KitApi,
  res: KitResponse,
  plan: WritePlan,
  step: string,
): Promise<void> {
  if (res.status === 200 || res.status === 201 || res.status === 202) {
    const warnings = parseWarnings(res.json);
    if (warnings.length)
      throw new KitError(
        "MappingBroken",
        `custom_field:${warnings.join("|").slice(0, 120)}`,
        res.status,
      );
    return;
  }
  if (res.status === 422) {
    if (plan.fields.length) {
      // Was it an unknown field key, or bad data such as the email? Ask Kit
      // which field keys exist instead of reading the error text.
      const keys = await kit.listCustomFieldKeys();
      const missing = plan.fields.map(([k]) => k).filter((k) => !keys.has(k));
      if (missing.length)
        throw new KitError("MappingBroken", `custom_field:${missing[0]}`, 422);
    }
    throw new KitError(
      "Permanent",
      `${step}_rejected:${parseErrors(res.json).join("|").slice(0, 120) || "422"}`,
      422,
    );
  }
  expectOk(res, step);
}

function expectOk(res: KitResponse, step: string): void {
  const c = classifyStatus(res.status);
  if (c === "ok") return;
  if (c === "caller")
    throw new KitError("Permanent", `${step}_status_${res.status}`, res.status);
  throw new KitError(c, `${step}_status_${res.status}`, res.status);
}

export function fieldsMatch(
  stored: Record<string, string | null>,
  sent: Array<[string, string]>,
): boolean {
  return sent.every(([k, v]) => stored[k] === v);
}
