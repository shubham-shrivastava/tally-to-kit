/**
 * Public, aggregate-only health and the privacy page.
 * Never returns ids, emails or anything about one submission.
 */
import { now } from "../core/runtime";
import type { Ctx } from "../core/session";
import { page } from "../ui/page";

export async function statusJson(c: Ctx): Promise<Response> {
  const env = c.env;
  const t = now();
  const dayAgo = t - 24 * 3600_000;
  const byStatus = await env.DB.prepare(
    "SELECT status, COUNT(*) AS n FROM inbox GROUP BY status",
  ).all<{ status: string; n: number }>();
  const parked = await env.DB.prepare(
    "SELECT CASE WHEN park_reason LIKE 'mapping_broken:%' THEN 'mapping_broken' ELSE park_reason END AS reason, COUNT(*) AS n FROM inbox WHERE status = 'parked' GROUP BY reason",
  ).all<{ reason: string; n: number }>();
  const done = await env.DB.prepare(
    "SELECT done_at - received_at AS ms FROM inbox WHERE status = 'done' AND done_at >= ? ORDER BY ms",
  )
    .bind(dayAgo)
    .all<{ ms: number }>();
  const dup = await env.DB.prepare(
    "SELECT kind, COUNT(*) AS n FROM events WHERE ts >= ? AND kind IN ('received', 'duplicate_delivery', 'update_delivery', 'rate_limited', 'retry_scheduled') GROUP BY kind",
  )
    .bind(dayAgo)
    .all<{ kind: string; n: number }>();
  const stuck = await env.DB.prepare(
    "SELECT SUM(CASE WHEN status = 'leased' AND lease_until < ? THEN 1 ELSE 0 END) AS expired_leases, SUM(CASE WHEN status = 'pending' AND next_attempt_at < ? THEN 1 ELSE 0 END) AS overdue_pending FROM inbox",
  )
    .bind(t, t - 5 * 60_000)
    .first<{ expired_leases: number | null; overdue_pending: number | null }>();
  const ms = done.results.map((r) => r.ms);
  const pct = (p: number) =>
    ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]! : null;
  return c.json({
    generated_at: new Date(t).toISOString(),
    inbox: Object.fromEntries(byStatus.results.map((r) => [r.status, r.n])),
    parked_by_reason: Object.fromEntries(
      parked.results.map((r) => [r.reason ?? "unknown", r.n]),
    ),
    last_24h: {
      processed: ms.length,
      receive_to_done_ms: { p50: pct(0.5), p95: pct(0.95) },
      events: Object.fromEntries(dup.results.map((r) => [r.kind, r.n])),
    },
    invariants: {
      expired_leases: stuck?.expired_leases ?? 0,
      pending_overdue_5m: stuck?.overdue_pending ?? 0,
    },
  });
}

export function privacyPage(): Response {
  return page(
    "Privacy",
    `<p>Tally to Kit copies the answers from a Tally form you connect into your own Kit account, as you mapped them.</p>
<ul>
<li>Kit access tokens and Tally signing secrets are stored encrypted (AES-256-GCM).</li>
<li>Each submission is stored encrypted. Once it is in Kit it is deleted after 7 days; if it can never be delivered, 30 days after that. A submission waiting for you (for example on a broken mapping) is kept until you fix or retry it.</li>
<li>Logs hold ids and status codes only: never email addresses, names, answers or tokens.</li>
<li>Nothing is sold or shared. Disconnecting revokes our Kit access and stops processing.</li>
</ul>`,
  );
}
