/**
 * Cron, every minute: the safety sweeper (build plan 3.4). It only catches
 * rows whose Durable Object alarm was lost; normal processing never waits
 * for it.
 */
import type { Env } from "./env";
import { log } from "./core/log";
import { now } from "./core/runtime";
import { accountStub } from "./routes/kit-oauth";

export const PURGE_DONE_AFTER_MS = 7 * 24 * 3600_000;
export const PURGE_FAILED_AFTER_MS = 30 * 24 * 3600_000;

export async function sweep(
  env: Env,
): Promise<{ nudged: number; rechecked: number; purged: number }> {
  const t = now();
  const due = await env.DB.prepare(
    `SELECT DISTINCT account_id FROM inbox
     WHERE (status = 'pending' AND next_attempt_at <= ?1) OR (status = 'leased' AND lease_until < ?1)
     LIMIT 40`,
  )
    .bind(t)
    .all<{ account_id: number }>();
  let nudged = 0;
  for (const r of due.results ?? []) {
    try {
      await accountStub(env, r.account_id).enqueue(r.account_id);
      nudged++;
    } catch {
      log("warn", "sweep_enqueue_failed", { account_id: r.account_id });
    }
  }

  const lapsed = await env.DB.prepare(
    "SELECT id FROM accounts WHERE status = 'plan_lapsed' AND next_recheck_at <= ? LIMIT 5",
  )
    .bind(t)
    .all<{ id: number }>();
  let rechecked = 0;
  for (const a of lapsed.results ?? []) {
    try {
      await accountStub(env, a.id).recheckPlan();
      rechecked++;
    } catch {
      log("warn", "recheck_failed", { account_id: a.id });
    }
  }

  const purge = await env.DB.prepare(
    `UPDATE inbox SET payload_enc = NULL
     WHERE payload_enc IS NOT NULL AND ((status = 'done' AND done_at < ?) OR (status = 'failed' AND received_at < ?))`,
  )
    .bind(t - PURGE_DONE_AFTER_MS, t - PURGE_FAILED_AFTER_MS)
    .run();
  await env.DB.prepare("DELETE FROM seen_kit_events WHERE received_at < ?")
    .bind(t - 30 * 24 * 3600_000)
    .run();
  const purged = purge.meta?.changes ?? 0;
  if (nudged || rechecked || purged)
    log("info", "sweep", {
      count: nudged,
      reason: `rechecked:${rechecked} purged:${purged}`,
    });
  return { nudged, rechecked, purged };
}
