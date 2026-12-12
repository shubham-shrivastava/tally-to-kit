/**
 * POST /hooks/tally/:connectionId
 *
 * Check the signature, save the submission, put it on the queue, answer 200.
 * The Kit work happens later in the queue consumer. If saving or queueing
 * fails, the error answers 500 and Tally sends the delivery again.
 */
import { open, seal } from "./crypto";
import { payloadContext, type Job } from "./env";
import { mappableFields } from "./mapping";
import type { Ctx } from "./session";
import {
  answersHash,
  parseTally,
  verifyTallySignature,
  type TallySubmission,
} from "./tally";

export async function receiveTally(c: Ctx): Promise<Response> {
  const connection = await c.env.DB.prepare(
    "SELECT id, account_id, signing_secret_enc FROM connections WHERE id = ?",
  )
    .bind(c.req.param("connectionId") ?? "")
    .first<{ id: string; account_id: number; signing_secret_enc: string }>();
  if (!connection) return c.text("Not found", 404);

  const body = await c.req.arrayBuffer();
  const secret = await open(
    c.env.ENCRYPTION_KEY,
    connection.signing_secret_enc,
    `signing:${connection.id}`,
  );
  const signature = c.req.header("Tally-Signature");
  if (!(await verifyTallySignature(body, signature, secret)))
    return c.text("Invalid signature", 401);

  const text = new TextDecoder().decode(body);
  const sub = parseTally(text);
  if (!sub) return c.text("Not a Tally form response", 400);

  const hash = await answersHash(sub);
  const job: Job = {
    connectionId: connection.id,
    submissionId: sub.submissionId,
    contentHash: hash,
  };
  const existing = await c.env.DB.prepare(
    "SELECT status, content_hash FROM submissions WHERE connection_id = ? AND submission_id = ?",
  )
    .bind(job.connectionId, job.submissionId)
    .first<{ status: string; content_hash: string }>();
  if (existing?.content_hash === hash) {
    // Tally sent the same answers again. Queue it again only if it is not
    // delivered yet, in case our first queue send failed.
    if (existing.status === "pending") await c.env.QUEUE.send(job);
    return c.text("OK (duplicate)");
  }

  // New, or new answers for a submission we have (an edit): store and queue.
  await saveSubmission(c, job, connection.account_id, sub, text);
  await c.env.QUEUE.send(job);
  return c.text("OK");
}

async function saveSubmission(
  c: Ctx,
  job: Job,
  accountId: number,
  sub: TallySubmission,
  text: string,
): Promise<void> {
  const payload = await seal(c.env.ENCRYPTION_KEY, text, payloadContext(job));
  const fields = JSON.stringify(mappableFields(sub));
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO submissions (connection_id, submission_id, account_id, content_hash, payload_enc, status, received_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?6)
       ON CONFLICT DO UPDATE SET content_hash = ?4, payload_enc = ?5, status = 'pending', reason = NULL, updated_at = ?6`,
    ).bind(
      job.connectionId,
      job.submissionId,
      accountId,
      job.contentHash,
      payload,
      Date.now(),
    ),
    c.env.DB.prepare(
      "UPDATE connections SET fields_json = ? WHERE id = ?",
    ).bind(fields, job.connectionId),
  ]);
}
