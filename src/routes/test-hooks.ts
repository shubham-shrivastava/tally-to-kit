/**
 * Staging-only test hooks for the nightly live and end-to-end runs
 * (build plan 3.2). They answer 404 unless TEST_HOOKS is "1" and a
 * CI_RUN_TOKEN is set, and need that token as a bearer.
 */
import type { Env } from "../env";
import { timingSafeEqualStr } from "../core/crypto";
import { json, text } from "../core/http";
import { accountStub } from "./kit-oauth";

function allowed(req: Request, env: Env): boolean {
  if (env.TEST_HOOKS !== "1" || !env.CI_RUN_TOKEN) return false;
  const auth = req.headers.get("Authorization") ?? "";
  return timingSafeEqualStr(auth, `Bearer ${env.CI_RUN_TOKEN}`);
}

export async function testRun(req: Request, env: Env, _ctx: ExecutionContext, params: Record<string, string>): Promise<Response> {
  if (!allowed(req, env)) return text("Not found", 404);
  const row = await env.DB.prepare(
    "SELECT status, park_reason, outcome, attempts, kit_subscriber_id, received_at, done_at FROM inbox WHERE test_run_id = ? ORDER BY received_at DESC LIMIT 1",
  )
    .bind(params.runId ?? "")
    .first();
  return row ? json(row) : json({ status: "not_received" }, 404);
}

export async function testExpireToken(req: Request, env: Env): Promise<Response> {
  if (!allowed(req, env)) return text("Not found", 404);
  const body = (await req.json().catch(() => ({}))) as { account_id?: unknown };
  if (typeof body.account_id !== "number") return json({ error: "account_id required" }, 400);
  return json({ expired: await accountStub(env, body.account_id).expireAccessToken() });
}
