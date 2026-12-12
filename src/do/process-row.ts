/**
 * Processing of one leased inbox row, and what each Kit error class does to it
 * (retry, park, fail). Runs inside the account's Durable Object.
 */
import { emailHash, open } from "../core/crypto";
import {
  addEvent,
  advanceApplied,
  finishRow,
  getApplied,
  getConnection,
  getMapping,
  parkAccountRows,
  setAccountStatus,
  type ClaimedRow,
} from "../core/db";
import { KitError, type KitApi } from "../core/kit-client";
import { log } from "../core/log";
import { MappingSchema, buildPlan, type WritePlan } from "../core/mapping";
import { executePlan } from "../core/execute-plan";
import { PLAN_RECHECK_MS, nextRetry } from "../core/retry";
import { now } from "../core/runtime";
import { parseTally } from "../sources/tally/parse";
import type { Env } from "../env";

type Settle = Parameters<typeof finishRow>[2];

async function settle(
  db: D1Database,
  accountId: number,
  row: ClaimedRow,
  set: Omit<Settle, "at">,
  eventKind: string,
  detail?: string,
): Promise<void> {
  await finishRow(db, row, { ...set, at: now() });
  await addEvent(db, {
    ts: now(),
    kind: eventKind,
    account_id: accountId,
    connection_id: row.connection_id,
    submission_id: row.submission_id,
    detail,
  });
}

/** Throws KitError for anything Kit-related; settles every other outcome itself. */
export async function processRow(
  env: Env,
  kit: KitApi,
  accountId: number,
  row: ClaimedRow,
): Promise<void> {
  const db = env.DB;
  const mapping = await getMapping(db, row.connection_id);
  if (!mapping || !(await getConnection(db, row.connection_id))) {
    return settle(
      db,
      accountId,
      row,
      { status: "parked", park_reason: "no_mapping" },
      "parked",
      "no_mapping",
    );
  }
  if (!row.payload_enc)
    return settle(
      db,
      accountId,
      row,
      { status: "failed", park_reason: "payload_purged" },
      "failed",
    );

  const raw = await open(
    env.TOKEN_KEK,
    row.payload_enc,
    `${row.connection_id}:${row.submission_id}`,
  );
  const parsed = parseTally(new TextEncoder().encode(raw));
  if (!parsed.ok)
    return settle(
      db,
      accountId,
      row,
      { status: "failed", park_reason: `unparseable:${parsed.reason}` },
      "failed",
    );

  const plan = buildPlan(
    parsed.submission,
    MappingSchema.parse(JSON.parse(mapping.json)),
  );
  if (plan.kind === "reject")
    return settle(
      db,
      accountId,
      row,
      {
        status: "failed",
        park_reason: plan.reason,
        last_error_class: "Permanent",
      },
      "failed",
      plan.reason,
    );
  if (plan.kind === "skip")
    return settle(
      db,
      accountId,
      row,
      { status: "done", outcome: `skipped_${plan.reason}` },
      "done",
    );

  const referrer = parsed.submission.formId
    ? `https://tally.so/r/${parsed.submission.formId}`
    : env.PUBLIC_URL;
  await applyPlan(env, kit, accountId, row, plan, referrer, mapping.version);
}

/**
 * Ordering: if a newer submission for this person was already applied, skip
 * the upsert and field writes (they would overwrite newer values) and only
 * add tags, sequence and form, which are additive.
 */
async function applyPlan(
  env: Env,
  kit: KitApi,
  accountId: number,
  row: ClaimedRow,
  plan: WritePlan,
  referrer: string,
  mappingVersion: number,
): Promise<void> {
  const db = env.DB;
  const hash = await emailHash(env.EMAIL_PEPPER, plan.email);
  const applied = await getApplied(db, accountId, hash);
  const staleSubscriberId =
    applied && applied.last_occurred_at > row.occurred_at
      ? applied.kit_subscriber_id
      : null;

  const result = await executePlan(kit, plan, { staleSubscriberId, referrer });
  if (staleSubscriberId === null)
    await advanceApplied(
      db,
      accountId,
      hash,
      row.occurred_at,
      result.subscriberId,
    );

  // Open decision D15: Kit's upsert cannot re-activate someone who
  // unsubscribed. Default: record it and show it; it is not a failure.
  const outcome =
    result.subscriberState === "cancelled"
      ? "subscriber_cancelled"
      : staleSubscriberId
        ? "applied_stale_fields_skipped"
        : "applied";
  await settle(
    db,
    accountId,
    row,
    {
      status: "done",
      outcome,
      kit_subscriber_id: result.subscriberId,
      mapping_version: mappingVersion,
      email_hash: hash,
      attempts: row.attempts + 1,
    },
    "done",
    outcome,
  );
  log("info", "row_done", {
    account_id: accountId,
    connection_id: row.connection_id,
    submission_id: row.submission_id,
    reason: outcome,
  });
}

/** Returns "batch" to end this run (rate limited), "account" if the account cannot be served, else null. */
export async function handleRowError(
  db: D1Database,
  accountId: number,
  row: ClaimedRow,
  e: KitError,
): Promise<"batch" | "account" | null> {
  const attempts = row.attempts + 1;
  const error = { last_error_class: e.cls, last_kit_status: e.status };
  log("warn", "row_error", {
    account_id: accountId,
    connection_id: row.connection_id,
    submission_id: row.submission_id,
    error_class: e.cls,
    kit_status: e.status,
  });
  switch (e.cls) {
    case "RateLimited":
      // Not the row's fault: back to pending at the end of the pause, no attempt counted.
      await finishRow(db, row, {
        status: "pending",
        at: now(),
        next_attempt_at: e.until ?? now() + 60_000,
        ...error,
      });
      return "batch";
    case "Retryable": {
      const retry = nextRetry(attempts, row.first_attempt_at, now());
      if (retry.giveUp)
        await settle(
          db,
          accountId,
          row,
          {
            status: "failed",
            attempts,
            park_reason: "retry_exhausted",
            ...error,
          },
          "failed",
          "retry_exhausted",
        );
      else
        await settle(
          db,
          accountId,
          row,
          {
            status: "pending",
            attempts,
            next_attempt_at: retry.nextAttemptAt,
            ...error,
          },
          "retry_scheduled",
        );
      return null;
    }
    case "AuthRevoked":
      await setAccountStatus(db, accountId, "needs_reauth", e.detail, now());
      await parkRowAndAccount(db, accountId, row, "needs_reauth", error);
      return "account";
    case "AccessDenied":
      await setAccountStatus(
        db,
        accountId,
        "plan_lapsed",
        e.detail,
        now(),
        now() + PLAN_RECHECK_MS,
      );
      await parkRowAndAccount(db, accountId, row, "plan_lapsed", error);
      return "account";
    case "MappingBroken":
      await settle(
        db,
        accountId,
        row,
        {
          status: "parked",
          attempts,
          park_reason: `mapping_broken:${e.detail}`,
          ...error,
        },
        "parked",
        e.detail,
      );
      await db
        .prepare(
          "UPDATE connections SET status = 'mapping_broken', status_reason = ? WHERE id = ?",
        )
        .bind(e.detail, row.connection_id)
        .run();
      return null;
    case "Permanent":
      await settle(
        db,
        accountId,
        row,
        { status: "failed", attempts, park_reason: e.detail, ...error },
        "failed",
        e.detail,
      );
      return null;
  }
}

async function parkRowAndAccount(
  db: D1Database,
  accountId: number,
  row: ClaimedRow,
  reason: string,
  error: Partial<Settle>,
): Promise<void> {
  await finishRow(db, row, {
    status: "parked",
    at: now(),
    park_reason: reason,
    ...error,
  });
  await parkAccountRows(db, accountId, reason);
}
