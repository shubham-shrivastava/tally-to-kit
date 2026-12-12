/**
 * The queue consumer: takes one submission at a time and writes it to Kit.
 *
 * Cloudflare Queues does the waiting and retrying. Our only job is to say,
 * for each message, "done" (ack) or "try again in N seconds" (retry). After
 * the retries configured in wrangler.jsonc, a message moves to the failed
 * queue, whose consumer marks the submission failed.
 */
import { z } from "zod";
import { open } from "./crypto";
import type { Env, Job } from "./env";
import { KitError, kitFor, type KitCall } from "./kit";
import { MappingSchema, buildPlan, type WritePlan } from "./mapping";
import { parseTally } from "./tally";

/** 1 min, 2, 4, ... capped at 4 h: about 12 h over 10 retries, inside the 24 h a message is kept. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(60 * 2 ** (attempts - 1), 4 * 3600);
}

export async function deliverBatch(
  batch: MessageBatch<Job>,
  env: Env,
): Promise<void> {
  for (const message of batch.messages) {
    try {
      await deliver(env, message.body);
      message.ack();
    } catch (e) {
      if (e instanceof KitError && e.problem === "rate_limited") {
        // Kit sends no Retry-After; its docs say a minute resets the limit.
        // Messages already acked stay acked.
        batch.retryAll({ delaySeconds: 60 });
        return;
      }
      console.warn("delivery_retry", message.body.submissionId, String(e));
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** The failed queue: Kit stayed unreachable through every retry. */
export async function failBatch(
  batch: MessageBatch<Job>,
  env: Env,
): Promise<void> {
  for (const { body } of batch.messages)
    await setStatus(
      env,
      body,
      "failed",
      "gave up after every retry (about 12 hours)",
    );
  batch.ackAll();
}

interface Row {
  account_id: number;
  status: string;
  content_hash: string;
  payload_enc: string | null;
  account_status: string;
  mapping_json: string | null;
}

/** Throws KitError (or any error) when the message should be retried. */
async function deliver(env: Env, job: Job): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT s.account_id, s.status, s.content_hash, s.payload_enc, a.status AS account_status, c.mapping_json
     FROM submissions s JOIN connections c ON c.id = s.connection_id JOIN accounts a ON a.id = s.account_id
     WHERE s.connection_id = ? AND s.submission_id = ?`,
  )
    .bind(job.connectionId, job.submissionId)
    .first<Row>();
  // Done, parked or failed already (a duplicate message), or deleted.
  if (row?.status !== "pending" || !row.payload_enc) return;
  if (row.account_status !== "active")
    return setStatus(env, job, "parked", row.account_status, row.content_hash);
  if (!row.mapping_json)
    return setStatus(env, job, "parked", "no_mapping", row.content_hash);

  const text = await open(env.TOKEN_KEK, row.payload_enc, payloadContext(job));
  const sub = parseTally(text);
  if (!sub)
    return setStatus(env, job, "failed", "unreadable", row.content_hash);
  const plan = buildPlan(
    sub,
    MappingSchema.parse(JSON.parse(row.mapping_json)),
  );
  if (plan.kind === "reject")
    return setStatus(env, job, "failed", plan.reason, row.content_hash);
  if (plan.kind === "skip")
    return setStatus(env, job, "done", plan.reason, row.content_hash);
  const referrer = `https://tally.so/r/${sub.formId ?? ""}`;
  const parkReason = await writeOrPark(env, row.account_id, plan, referrer);
  if (parkReason)
    return setStatus(env, job, "parked", parkReason, row.content_hash);
  await setStatus(env, job, "done", null, row.content_hash);
}

/** Writes the plan; returns a park reason if Kit refused it for good, else null. */
async function writeOrPark(
  env: Env,
  accountId: number,
  plan: WritePlan,
  referrer: string,
): Promise<string | null> {
  try {
    await writeToKit(kitFor(env, accountId), plan, referrer);
    return null;
  } catch (e) {
    if (!(e instanceof KitError)) throw e;
    if (e.problem === "park") return e.message;
    if (e.problem === "needs_reauth" || e.problem === "no_access") {
      // The whole account is stuck: later submissions park without calling Kit.
      await env.DB.prepare("UPDATE accounts SET status = ? WHERE id = ?")
        .bind(e.problem, accountId)
        .run();
      return e.problem;
    }
    throw e;
  }
}

const Subscriber = z.object({ subscriber: z.object({ id: z.number() }) });
const BulkTagResult = z.object({
  failures: z.array(z.object({ errors: z.array(z.string()) })).catch([]),
});

/**
 * Every step is safe to repeat (Kit's upsert finds the subscriber by email,
 * and adding a tag, sequence or form twice changes nothing), so a plan cut
 * short by an error simply runs again from the top.
 */
export async function writeToKit(
  kit: KitCall,
  plan: WritePlan,
  referrer: string,
): Promise<void> {
  const person = {
    email_address: plan.email,
    ...(plan.firstName === null ? {} : { first_name: plan.firstName }),
  };
  const created = await kit("POST", "/v4/subscribers", person);
  const id = Subscriber.parse(created).subscriber.id;
  // Kit applies at most 10 custom fields at once; more are written later.
  for (let i = 0; i < plan.fields.length; i += 10) {
    const fields = Object.fromEntries(plan.fields.slice(i, i + 10));
    await kit("PUT", `/v4/subscribers/${id}`, { ...person, fields });
  }
  if (plan.tagIds.length) {
    const taggings = plan.tagIds.map((tag_id) => ({
      tag_id,
      subscriber_id: id,
    }));
    const result = await kit("POST", "/v4/bulk/tags/subscribers", { taggings });
    // A deleted tag is not an error status here: it is listed in `failures`.
    const failure = BulkTagResult.parse(result).failures[0];
    if (failure)
      throw new KitError("park", `tag: ${failure.errors.join("; ")}`);
  }
  if (plan.sequenceId !== null)
    await kit("POST", `/v4/sequences/${plan.sequenceId}/subscribers/${id}`, {});
  if (plan.formId !== null)
    await kit("POST", `/v4/forms/${plan.formId}/subscribers/${id}`, {
      referrer,
    });
}

export const payloadContext = (job: Job) =>
  `${job.connectionId}:${job.submissionId}`;

/**
 * Sets a submission's status. When `contentHash` is given, only if the
 * answers did not change meanwhile: an edit that arrived during delivery
 * stays pending and is delivered by its own message. Done clears the payload.
 */
async function setStatus(
  env: Env,
  job: Job,
  status: "done" | "parked" | "failed",
  reason: string | null,
  contentHash?: string,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE submissions SET status = ?1, reason = ?2, updated_at = ?3,
       payload_enc = CASE WHEN ?1 = 'done' THEN NULL ELSE payload_enc END
     WHERE connection_id = ?4 AND submission_id = ?5 AND status = 'pending' AND content_hash = COALESCE(?6, content_hash)`,
  )
    .bind(
      status,
      reason,
      Date.now(),
      job.connectionId,
      job.submissionId,
      contentHash ?? null,
    )
    .run();
}

/** Moves matching submissions back to pending and queues them again. `where` is a fixed SQL filter from our code. */
export async function requeue(
  env: Env,
  where: string,
  ...binds: unknown[]
): Promise<number> {
  const { results } = await env.DB.prepare(
    `UPDATE submissions SET status = 'pending', reason = NULL, updated_at = ? WHERE ${where}
     RETURNING connection_id AS connectionId, submission_id AS submissionId`,
  )
    .bind(Date.now(), ...binds)
    .all<Job>();
  // sendBatch takes at most 100 messages.
  for (let i = 0; i < results.length; i += 100)
    await env.QUEUE.sendBatch(
      results.slice(i, i + 100).map((body) => ({ body })),
    );
  return results.length;
}
