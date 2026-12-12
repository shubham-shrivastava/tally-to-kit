/**
 * POST /hooks/tally/:connectionId (build plan 3.4).
 *
 * Persist first, answer fast, do the Kit work later in the account's Durable
 * Object. Tally counts a delivery as failed unless it gets a 2xx within 10 s.
 */
import type { Env } from "../env";
import { keyringFromEnv, open, seal, sha256Hex } from "../core/crypto";
import { addEvent, getConnection } from "../core/db";
import { BodyTooLarge, readBodyCapped, text } from "../core/http";
import { log } from "../core/log";
import { now } from "../core/runtime";
import { canonicalContent, parseTally } from "../sources/tally/parse";
import { verifyTallySignature } from "../sources/tally/verify";
import { accountStub } from "./kit-oauth";

export const MAX_BODY_BYTES = 256 * 1024;

export async function tallyWebhook(req: Request, env: Env, _ctx: ExecutionContext, params: Record<string, string>): Promise<Response> {
  const route = "/hooks/tally";
  const connectionId = params.connectionId ?? "";
  const connection = await getConnection(env.DB, connectionId);
  // Unknown or deleted: 404. Tally documents no status that stops its retries.
  if (!connection || connection.status === "deleted") return text("Not found", 404);

  let raw: Uint8Array;
  try {
    raw = await readBodyCapped(req, MAX_BODY_BYTES);
  } catch (e) {
    if (e instanceof BodyTooLarge) {
      log("warn", "body_too_large", { route, connection_id: connectionId });
      return text("Payload too large", 413);
    }
    throw e;
  }

  const ring = keyringFromEnv(env);
  const secret = connection.signing_secret_enc ? await open(ring, connection.signing_secret_enc, `signing:${connection.id}`) : null;
  const verified = await verifyTallySignature(raw, req.headers, secret, connection.require_signature === 1);
  if (!verified.ok) {
    log("warn", "signature_rejected", { route, connection_id: connectionId, reason: verified.reason });
    return text("Invalid signature", 401);
  }

  const parsed = parseTally(raw);
  if (!parsed.ok) {
    log("warn", "payload_rejected", { route, connection_id: connectionId, reason: parsed.reason });
    return text(`Bad payload: ${parsed.reason}`, 400);
  }
  const sub = parsed.submission;
  const at = now();
  const contentHash = await sha256Hex(canonicalContent(sub));
  const rawText = new TextDecoder().decode(raw);
  const payloadEnc = await seal(ring, rawText, `${connection.id}:${sub.submissionId}`);
  const occurredAt = sub.occurredAt || at;
  const runId = env.TEST_HOOKS === "1" ? testRunId(sub.fields) : null;
  const ids = { account_id: connection.account_id, connection_id: connection.id, submission_id: sub.submissionId };

  try {
    const ins = await env.DB.prepare(
      `INSERT INTO inbox (connection_id, submission_id, account_id, event_id, content_hash, occurred_at, received_at, payload_enc, status, next_attempt_at, test_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT (connection_id, submission_id) DO NOTHING`,
    )
      .bind(connection.id, sub.submissionId, connection.account_id, sub.eventId, contentHash, occurredAt, at, payloadEnc, at, runId)
      .run();

    if ((ins.meta?.changes ?? 0) === 0) {
      const existing = await env.DB.prepare("SELECT content_hash FROM inbox WHERE connection_id = ? AND submission_id = ?")
        .bind(connection.id, sub.submissionId)
        .first<{ content_hash: string }>();
      if (existing?.content_hash === contentHash) {
        log("info", "duplicate_delivery", { route, ...ids });
        await addEvent(env.DB, { ts: at, kind: "duplicate_delivery", ...ids });
        return text("OK (duplicate)", 200);
      }
      // Same submission, new answers: an edit.
      // TODO(probe T3): confirm whether editing a Tally response re-fires the
      // webhook. If it does, this path re-applies fields and additive tags.
      await env.DB.prepare(
        `UPDATE inbox SET content_hash = ?, payload_enc = ?, content_version = content_version + 1, event_id = ?,
           status = 'pending', park_reason = NULL, next_attempt_at = ?, attempts = 0, first_attempt_at = NULL
         WHERE connection_id = ? AND submission_id = ?`,
      )
        .bind(contentHash, payloadEnc, sub.eventId, at, connection.id, sub.submissionId)
        .run();
      log("info", "update_delivery", { route, ...ids });
      await addEvent(env.DB, { ts: at, kind: "update_delivery", ...ids });
    } else {
      log("info", "received", { route, ...ids });
      await addEvent(env.DB, { ts: at, kind: "received", ...ids });
    }
  } catch (e) {
    // D1 failed: answer 500 so Tally retries; nothing was half-written (F19).
    log("error", "inbox_write_failed", { route, ...ids, reason: e instanceof Error ? e.name : "unknown" });
    return text("Temporarily unavailable", 500);
  }

  // The row is durable; if this nudge is lost the cron sweeper picks the row up (F17).
  try {
    await accountStub(env, connection.account_id).enqueue(connection.account_id);
  } catch {
    log("warn", "enqueue_failed", { route, ...ids });
  }
  return text("OK", 200);
}

/** Staging only: the nightly end-to-end run tags its submission with a hidden field `run_id`. */
function testRunId(fields: Array<{ type: string; label: string; value: unknown }>): string | null {
  const f = fields.find((x) => x.type === "HIDDEN_FIELDS" && x.label === "run_id");
  return typeof f?.value === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(f.value) ? f.value : null;
}
