/**
 * POST /hooks/tally/:connectionId
 *
 * Persist first, answer fast, do the Kit work later in the account's Durable
 * Object. Tally counts a delivery as failed unless it gets a 2xx within 10 s.
 */
import { open, seal, sha256Hex } from "../core/crypto";
import { addEvent, getConnection } from "../core/db";
import { log } from "../core/log";
import { now } from "../core/runtime";
import type { Ctx } from "../core/session";
import { canonicalContent, parseTally } from "../sources/tally/parse";
import { verifyTallySignature } from "../sources/tally/verify";
import type { NormalizedSubmission } from "../sources/types";
import { accountStub } from "../do/account";

/** Body cap, applied with Hono's bodyLimit middleware in index.ts. */
export const MAX_BODY_BYTES = 256 * 1024;

export async function tallyWebhook(c: Ctx): Promise<Response> {
  const connection = await getConnection(
    c.env.DB,
    c.req.param("connectionId") ?? "",
  );
  // Unknown connection: 404. Tally documents no status that stops its retries.
  if (!connection) return c.text("Not found", 404);
  const ids = {
    account_id: connection.account_id,
    connection_id: connection.id,
  };

  const raw = new Uint8Array(await c.req.arrayBuffer());
  const secret = await open(
    c.env.TOKEN_KEK,
    connection.signing_secret_enc,
    `signing:${connection.id}`,
  );
  if (
    !(await verifyTallySignature(raw, c.req.header("Tally-Signature"), secret))
  ) {
    log("warn", "signature_rejected", ids);
    return c.text("Invalid signature", 401);
  }
  const parsed = parseTally(raw);
  if (!parsed.ok) {
    log("warn", "payload_rejected", { ...ids, reason: parsed.reason });
    return c.text(`Bad payload: ${parsed.reason}`, 400);
  }

  try {
    const kind = await storeSubmission(
      c,
      connection.id,
      connection.account_id,
      parsed.submission,
      raw,
    );
    log("info", kind, {
      ...ids,
      submission_id: parsed.submission.submissionId,
    });
    if (kind === "duplicate_delivery") return c.text("OK (duplicate)", 200);
  } catch {
    // D1 failed: 500 so Tally retries; nothing was half-written (F19).
    log("error", "inbox_write_failed", ids);
    return c.text("Temporarily unavailable", 500);
  }

  // The row is durable. If this nudge is lost, the cron sweeper picks it up (F17).
  try {
    await accountStub(c.env, connection.account_id).enqueue(
      connection.account_id,
    );
  } catch {
    log("warn", "enqueue_failed", ids);
  }
  return c.text("OK", 200);
}

type StoreResult = "received" | "duplicate_delivery" | "update_delivery";

/**
 * Inserts the inbox row, deduped on (connection, submissionId). Same answers
 * again: a duplicate. Different answers: an edit, which is processed again.
 */
async function storeSubmission(
  c: Ctx,
  connectionId: string,
  accountId: number,
  sub: NormalizedSubmission,
  raw: Uint8Array,
): Promise<StoreResult> {
  const db = c.env.DB;
  const at = now();
  const hash = await sha256Hex(canonicalContent(sub));
  const payload = await seal(
    c.env.TOKEN_KEK,
    new TextDecoder().decode(raw),
    `${connectionId}:${sub.submissionId}`,
  );
  const runId = c.env.TEST_HOOKS === "1" ? testRunId(sub) : null;
  const ids = {
    ts: at,
    account_id: accountId,
    connection_id: connectionId,
    submission_id: sub.submissionId,
  };

  const inserted = await db
    .prepare(
      `INSERT INTO inbox (connection_id, submission_id, account_id, event_id, content_hash, occurred_at, received_at, payload_enc, status, next_attempt_at, test_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT (connection_id, submission_id) DO NOTHING`,
    )
    .bind(
      connectionId,
      sub.submissionId,
      accountId,
      sub.eventId,
      hash,
      sub.occurredAt || at,
      at,
      payload,
      at,
      runId,
    )
    .run();
  if (inserted.meta.changes > 0) {
    await addEvent(db, { ...ids, kind: "received" });
    return "received";
  }

  const existing = await db
    .prepare(
      "SELECT content_hash FROM inbox WHERE connection_id = ? AND submission_id = ?",
    )
    .bind(connectionId, sub.submissionId)
    .first<{ content_hash: string }>();
  if (existing?.content_hash === hash) {
    await addEvent(db, { ...ids, kind: "duplicate_delivery" });
    return "duplicate_delivery";
  }
  // TODO(probe T3): confirm whether editing a Tally response re-fires the webhook.
  await db
    .prepare(
      `UPDATE inbox SET content_hash = ?, payload_enc = ?, content_version = content_version + 1, event_id = ?,
         status = 'pending', park_reason = NULL, next_attempt_at = ?, attempts = 0, first_attempt_at = NULL
       WHERE connection_id = ? AND submission_id = ?`,
    )
    .bind(hash, payload, sub.eventId, at, connectionId, sub.submissionId)
    .run();
  await addEvent(db, { ...ids, kind: "update_delivery" });
  return "update_delivery";
}

/** Staging only: the nightly end-to-end run tags its submission with a hidden field `run_id`. */
function testRunId(sub: NormalizedSubmission): string | null {
  const value = sub.fields.find(
    (f) => f.type === "HIDDEN_FIELDS" && f.label === "run_id",
  )?.value;
  return typeof value === "string" && /^[\w.-]{1,80}$/.test(value)
    ? value
    : null;
}
