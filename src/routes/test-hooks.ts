/**
 * Staging-only test hooks for the nightly live and end-to-end runs. They
 * answer 404 unless TEST_HOOKS is "1" and CI_RUN_TOKEN is set, and need that
 * token as a bearer.
 */
import type { MiddlewareHandler } from "hono";
import { safeEqual } from "../core/crypto";
import type { AppEnv, Ctx } from "../core/session";
import { accountStub } from "../do/account";

export const requireTestToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = c.env.CI_RUN_TOKEN;
  if (
    c.env.TEST_HOOKS !== "1" ||
    !token ||
    !safeEqual(c.req.header("Authorization") ?? "", `Bearer ${token}`)
  ) {
    return c.text("Not found", 404);
  }
  await next();
};

export async function testRun(c: Ctx): Promise<Response> {
  const row = await c.env.DB.prepare(
    "SELECT status, park_reason, outcome, attempts, kit_subscriber_id, received_at, done_at FROM inbox WHERE test_run_id = ? ORDER BY received_at DESC LIMIT 1",
  )
    .bind(c.req.param("runId") ?? "")
    .first();
  return row ? c.json(row) : c.json({ status: "not_received" }, 404);
}

export async function testExpireToken(c: Ctx): Promise<Response> {
  const body = await c.req
    .json<{ account_id?: unknown }>()
    .catch(() => ({ account_id: undefined }));
  if (typeof body.account_id !== "number")
    return c.json({ error: "account_id required" }, 400);
  return c.json({
    expired: await accountStub(c.env, body.account_id).expireAccessToken(),
  });
}
