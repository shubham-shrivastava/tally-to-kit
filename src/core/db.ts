/**
 * D1 queries. All times are ms since the epoch, passed in from `now()`.
 */
import { log } from "./log";

export type AccountStatus =
  "active" | "needs_reauth" | "plan_lapsed" | "uninstalled";

export interface AccountRow {
  id: number;
  name: string | null;
  plan_type: string | null;
  on_trial: number | null;
  trial_lapse_date: string | null;
  status: AccountStatus;
  status_reason: string | null;
  kit_webhook_endpoint_id: number | null;
  kit_webhook_secret_enc: string | null;
  next_recheck_at: number | null;
}

export interface ConnectionRow {
  id: string;
  account_id: number;
  name: string;
  signing_secret_enc: string;
  status: "active" | "mapping_broken";
  status_reason: string | null;
  created_at: number;
}

export interface MappingRow {
  connection_id: string;
  version: number;
  json: string;
}

export interface ClaimedRow {
  connection_id: string;
  submission_id: string;
  content_version: number;
  occurred_at: number;
  received_at: number;
  payload_enc: string | null;
  attempts: number;
  first_attempt_at: number;
  lease_id: string;
}

export async function getAccount(
  db: D1Database,
  id: number,
): Promise<AccountRow | null> {
  return db
    .prepare("SELECT * FROM accounts WHERE id = ?")
    .bind(id)
    .first<AccountRow>();
}

export async function setAccountStatus(
  db: D1Database,
  id: number,
  status: AccountStatus,
  reason: string | null,
  at: number,
  recheckAt: number | null = null,
): Promise<void> {
  await db
    .prepare(
      "UPDATE accounts SET status = ?, status_reason = ?, next_recheck_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(status, reason, recheckAt, at, id)
    .run();
}

export async function getConnection(
  db: D1Database,
  id: string,
): Promise<ConnectionRow | null> {
  return db
    .prepare("SELECT * FROM connections WHERE id = ?")
    .bind(id)
    .first<ConnectionRow>();
}

export async function getMapping(
  db: D1Database,
  connectionId: string,
): Promise<MappingRow | null> {
  return db
    .prepare(
      "SELECT connection_id, version, json FROM mappings WHERE connection_id = ?",
    )
    .bind(connectionId)
    .first<MappingRow>();
}

export async function addEvent(
  db: D1Database,
  e: {
    ts: number;
    kind: string;
    account_id?: number | null;
    connection_id?: string | null;
    submission_id?: string | null;
    attempt?: number | null;
    kit_status?: number | null;
    duration_ms?: number | null;
    detail?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO events (ts, account_id, connection_id, submission_id, kind, attempt, kit_status, duration_ms, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      e.ts,
      e.account_id ?? null,
      e.connection_id ?? null,
      e.submission_id ?? null,
      e.kind,
      e.attempt ?? null,
      e.kit_status ?? null,
      e.duration_ms ?? null,
      e.detail ?? null,
    )
    .run();
}

/**
 * Leases up to `limit` due rows of one account, oldest submission first. One
 * UPDATE ... RETURNING statement, so two processors can never lease the same
 * row (fault F18).
 */
export async function claimDue(
  db: D1Database,
  accountId: number,
  at: number,
  leaseUntil: number,
  leaseId: string,
  limit: number,
): Promise<ClaimedRow[]> {
  const res = await db
    .prepare(
      `UPDATE inbox SET status = 'leased', lease_until = ?1, lease_id = ?2, first_attempt_at = COALESCE(first_attempt_at, ?3)
       WHERE rowid IN (
         SELECT rowid FROM inbox
         WHERE account_id = ?4
           AND ((status = 'pending' AND next_attempt_at <= ?3) OR (status = 'leased' AND lease_until < ?3))
         ORDER BY occurred_at, received_at
         LIMIT ?5)
       RETURNING connection_id, submission_id, content_version, occurred_at, received_at, payload_enc, attempts, first_attempt_at, lease_id`,
    )
    .bind(leaseUntil, leaseId, at, accountId, limit)
    .all<ClaimedRow>();
  const rows = res.results ?? [];
  rows.sort(
    (a, b) => a.occurred_at - b.occurred_at || a.received_at - b.received_at,
  );
  return rows;
}

/** Finishes a leased row only if we still hold the lease and no edit arrived meanwhile. */
export async function finishRow(
  db: D1Database,
  row: Pick<
    ClaimedRow,
    "connection_id" | "submission_id" | "lease_id" | "content_version"
  >,
  set: {
    status: "done" | "pending" | "parked" | "failed";
    at: number;
    next_attempt_at?: number;
    attempts?: number;
    park_reason?: string | null;
    outcome?: string | null;
    kit_subscriber_id?: number | null;
    last_error_class?: string | null;
    last_kit_status?: number | null;
    mapping_version?: number | null;
    email_hash?: string | null;
  },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE inbox SET status = ?1, lease_id = NULL, lease_until = NULL,
         next_attempt_at = COALESCE(?2, next_attempt_at),
         attempts = COALESCE(?3, attempts),
         park_reason = ?4, outcome = COALESCE(?5, outcome),
         kit_subscriber_id = COALESCE(?6, kit_subscriber_id),
         last_error_class = ?7, last_kit_status = ?8,
         mapping_version = COALESCE(?9, mapping_version),
         email_hash = COALESCE(?10, email_hash),
         done_at = CASE WHEN ?1 = 'done' THEN ?11 ELSE done_at END
       WHERE connection_id = ?12 AND submission_id = ?13 AND lease_id = ?14 AND content_version = ?15`,
    )
    .bind(
      set.status,
      set.next_attempt_at ?? null,
      set.attempts ?? null,
      set.park_reason ?? null,
      set.outcome ?? null,
      set.kit_subscriber_id ?? null,
      set.last_error_class ?? null,
      set.last_kit_status ?? null,
      set.mapping_version ?? null,
      set.email_hash ?? null,
      set.at,
      row.connection_id,
      row.submission_id,
      row.lease_id,
      row.content_version,
    )
    .run();
  const changed = (res.meta?.changes ?? 0) > 0;
  if (!changed)
    log("warn", "finish_skipped", {
      connection_id: row.connection_id,
      submission_id: row.submission_id,
      reason: "lease_lost_or_edited",
    });
  return changed;
}

/** Parks every pending or leased row of an account (auth lost, plan lapsed, uninstalled). */
export async function parkAccountRows(
  db: D1Database,
  accountId: number,
  reason: string,
): Promise<number> {
  const res = await db
    .prepare(
      "UPDATE inbox SET status = 'parked', park_reason = ?, lease_id = NULL, lease_until = NULL WHERE account_id = ? AND status IN ('pending', 'leased')",
    )
    .bind(reason, accountId)
    .run();
  return res.meta?.changes ?? 0;
}

export async function unparkAccountRows(
  db: D1Database,
  accountId: number,
  at: number,
): Promise<number> {
  const res = await db
    .prepare(
      "UPDATE inbox SET status = 'pending', park_reason = NULL, next_attempt_at = ? WHERE account_id = ? AND status = 'parked' AND park_reason IN ('needs_reauth', 'plan_lapsed', 'uninstalled')",
    )
    .bind(at, accountId)
    .run();
  return res.meta?.changes ?? 0;
}

export async function unparkConnectionRows(
  db: D1Database,
  connectionId: string,
  at: number,
): Promise<number> {
  const res = await db
    .prepare(
      "UPDATE inbox SET status = 'pending', park_reason = NULL, next_attempt_at = ? WHERE connection_id = ? AND status = 'parked' AND (park_reason LIKE 'mapping_broken:%' OR park_reason = 'no_mapping')",
    )
    .bind(at, connectionId)
    .run();
  return res.meta?.changes ?? 0;
}

/** Earliest time any row of this account needs attention, or null if none. */
export async function nextDueAt(
  db: D1Database,
  accountId: number,
): Promise<number | null> {
  const r = await db
    .prepare(
      "SELECT MIN(CASE WHEN status = 'pending' THEN next_attempt_at ELSE lease_until END) AS t FROM inbox WHERE account_id = ? AND status IN ('pending', 'leased')",
    )
    .bind(accountId)
    .first<{ t: number | null }>();
  return r?.t ?? null;
}

export async function getApplied(
  db: D1Database,
  accountId: number,
  emailHash: string,
): Promise<{
  last_occurred_at: number;
  kit_subscriber_id: number | null;
} | null> {
  return db
    .prepare(
      "SELECT last_occurred_at, kit_subscriber_id FROM applied WHERE account_id = ? AND email_hash = ?",
    )
    .bind(accountId, emailHash)
    .first();
}

/** Moves the per-person watermark forward, never back. */
export async function advanceApplied(
  db: D1Database,
  accountId: number,
  emailHash: string,
  occurredAt: number,
  subscriberId: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO applied (account_id, email_hash, last_occurred_at, kit_subscriber_id) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (account_id, email_hash) DO UPDATE SET
         last_occurred_at = MAX(applied.last_occurred_at, excluded.last_occurred_at),
         kit_subscriber_id = excluded.kit_subscriber_id`,
    )
    .bind(accountId, emailHash, occurredAt, subscriberId)
    .run();
}
