/**
 * Cron, every minute: the safety sweeper. Normal processing never waits for
 * it; it catches rows whose Durable Object alarm was lost, re-checks lapsed
 * plans, and deletes payloads that are no longer needed.
 */
import { log } from "./core/log";
import { now } from "./core/runtime";
import type { Env } from "./env";
import { accountStub } from "./routes/kit-oauth";

const DAY_MS = 24 * 3600_000;

export async function sweep(env: Env): Promise<void> {
  await nudgeDueAccounts(env);
  await recheckLapsedPlans(env);
  await purgeOldData(env);
}

/** Rows that are due (or whose lease expired) but nobody is processing. */
async function nudgeDueAccounts(env: Env): Promise<void> {
  const due = await env.DB.prepare(
    `SELECT DISTINCT account_id FROM inbox
     WHERE (status = 'pending' AND next_attempt_at <= ?1) OR (status = 'leased' AND lease_until < ?1)
     LIMIT 40`,
  )
    .bind(now())
    .all<{ account_id: number }>();
  for (const { account_id } of due.results) {
    await accountStub(env, account_id)
      .enqueue(account_id)
      .catch(() => log("warn", "sweep_enqueue_failed", { account_id }));
  }
}

async function recheckLapsedPlans(env: Env): Promise<void> {
  const lapsed = await env.DB.prepare(
    "SELECT id FROM accounts WHERE status = 'plan_lapsed' AND next_recheck_at <= ? LIMIT 5",
  )
    .bind(now())
    .all<{ id: number }>();
  for (const { id } of lapsed.results) {
    await accountStub(env, id)
      .recheckPlan()
      .catch(() => log("warn", "recheck_failed", { account_id: id }));
  }
}

/** Payloads go 7 days after delivery (30 if never delivered); Kit event ids after 30 days. */
async function purgeOldData(env: Env): Promise<void> {
  const t = now();
  await env.DB.prepare(
    `UPDATE inbox SET payload_enc = NULL
     WHERE payload_enc IS NOT NULL AND ((status = 'done' AND done_at < ?) OR (status = 'failed' AND received_at < ?))`,
  )
    .bind(t - 7 * DAY_MS, t - 30 * DAY_MS)
    .run();
  await env.DB.prepare("DELETE FROM seen_kit_events WHERE received_at < ?")
    .bind(t - 30 * DAY_MS)
    .run();
}
