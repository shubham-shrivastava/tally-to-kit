/**
 * Runs one plan against Kit: upsert, fields, tags, sequence, form. Every step
 * is idempotent, so a plan cut short by a 429 or a 5xx is simply run again
 * from the top.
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

/** Above this many tags one bulk call is cheaper than single calls. */
export const BULK_TAG_THRESHOLD = 3;

export interface ExecuteOptions {
  /**
   * Set when a newer submission for this person was already applied: skip the
   * upsert and field writes (they would overwrite newer values) and only add
   * tags, sequence and form, which are additive.
   */
  staleSubscriberId: number | null;
  /** Sent as the form `referrer`, which the schema marks required. */
  referrer: string;
}

export async function executePlan(
  kit: KitApi,
  plan: WritePlan,
  opts: ExecuteOptions,
): Promise<{ subscriberId: number; subscriberState: string }> {
  const subscriber =
    opts.staleSubscriberId === null
      ? await writeSubscriber(kit, plan)
      : { id: opts.staleSubscriberId, state: "unknown" };
  await addTags(kit, plan.tagIds, subscriber.id);
  if (plan.sequenceId !== null)
    await addToSequence(kit, plan.sequenceId, subscriber.id);
  if (plan.formId !== null)
    await addToForm(kit, plan.formId, subscriber.id, opts.referrer);
  return { subscriberId: subscriber.id, subscriberState: subscriber.state };
}

async function writeSubscriber(
  kit: KitApi,
  plan: WritePlan,
): Promise<{ id: number; state: string }> {
  const [first = [], ...rest] = chunk(plan.fields, KIT_SYNC_FIELD_CHUNK);
  const upsert = { email: plan.email, firstName: plan.firstName };
  const res = await kit.upsertSubscriber({
    ...upsert,
    fields: Object.fromEntries(first),
  });
  await checkWrite(kit, res, plan, "upsert");
  const subscriber = parseSubscriber(res.json);
  if (!subscriber)
    throw new KitError("Retryable", "upsert_without_subscriber", res.status);

  // TODO(probe P2): whether the upsert applies `fields` to an existing
  // subscriber is not documented. We compare what Kit says it stored with
  // what we sent and PUT only on a mismatch, which is right either way.
  const putChunks = fieldsMatch(subscriber.fields, first)
    ? rest
    : [first, ...rest];
  for (const fields of putChunks) {
    const put = await kit.updateSubscriber(subscriber.id, {
      ...upsert,
      fields: Object.fromEntries(fields),
    });
    await checkWrite(kit, put, plan, "put");
  }
  return { id: subscriber.id, state: subscriber.state };
}

async function addTags(
  kit: KitApi,
  tagIds: number[],
  subscriberId: number,
): Promise<void> {
  if (tagIds.length <= BULK_TAG_THRESHOLD) {
    for (const tagId of tagIds) {
      const res = await kit.tagSubscriber(tagId, subscriberId);
      if (res.status === 404)
        throw new KitError("MappingBroken", `tag:${tagId}`, 404);
      expectOk(res, "tag");
    }
    return;
  }
  const res = await kit.bulkTag(
    tagIds.map((tag_id) => ({ tag_id, subscriber_id: subscriberId })),
  );
  expectOk(res, "bulk_tag");
  // A deleted tag is not a 404 here: the call is 200 with a failures array
  // ("Tag does not exist"). Parse it, or a broken mapping looks green.
  const failure = parseBulkTagFailures(res.json)[0];
  if (failure)
    throw new KitError(
      "MappingBroken",
      `tag:${failure.tagId ?? "unknown"}:${failure.errors.join("|")}`,
      res.status,
    );
}

async function addToSequence(
  kit: KitApi,
  sequenceId: number,
  subscriberId: number,
): Promise<void> {
  const res = await kit.addToSequence(sequenceId, subscriberId);
  if (res.status === 404)
    throw new KitError("MappingBroken", `sequence:${sequenceId}`, 404);
  // TODO(probe P10): the 422 for an inactive sequence is documented only on
  // the by-email add. A 422 here is treated as the sequence being unusable.
  if (res.status === 422)
    throw new KitError("MappingBroken", `sequence_inactive:${sequenceId}`, 422);
  expectOk(res, "sequence");
}

async function addToForm(
  kit: KitApi,
  formId: number,
  subscriberId: number,
  referrer: string,
): Promise<void> {
  const res = await kit.addToForm(formId, subscriberId, referrer);
  if (res.status === 404)
    throw new KitError("MappingBroken", `form:${formId}`, 404);
  // Archived, deleted and restricted forms answer 422 and create nothing.
  if (res.status === 422)
    throw new KitError("MappingBroken", `form_unavailable:${formId}`, 422);
  expectOk(res, "form");
}

/**
 * Kit's docs say two things about an unknown custom field key: "returns an
 * error" (summary) and "ignored and reported in the response warnings array"
 * (schema).
 * TODO(probe P1): settle which is real. Both park the row as MappingBroken.
 */
async function checkWrite(
  kit: KitApi,
  res: KitResponse,
  plan: WritePlan,
  step: string,
): Promise<void> {
  const warnings = parseWarnings(res.json);
  if (warnings.length)
    throw new KitError(
      "MappingBroken",
      `custom_field:${warnings.join("|")}`,
      res.status,
    );
  if (res.status !== 422) return expectOk(res, step);
  // Unknown field key or bad data (such as the email)? Ask Kit which keys
  // exist instead of reading the error text.
  const keys = plan.fields.length
    ? await kit.listCustomFieldKeys()
    : new Set<string>();
  const missing = plan.fields.map(([key]) => key).find((key) => !keys.has(key));
  if (missing)
    throw new KitError("MappingBroken", `custom_field:${missing}`, 422);
  throw new KitError(
    "Permanent",
    `${step}_rejected:${parseErrors(res.json).join("|") || "422"}`,
    422,
  );
}

function expectOk(res: KitResponse, step: string): void {
  const cls = classifyStatus(res.status);
  if (cls === "ok") return;
  throw new KitError(
    cls === "caller" ? "Permanent" : cls,
    `${step}_status_${res.status}`,
    res.status,
  );
}

export function fieldsMatch(
  stored: Record<string, string | null>,
  sent: Array<[string, string]>,
): boolean {
  return sent.every(([key, value]) => stored[key] === value);
}
