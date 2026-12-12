/**
 * Tally to Kit: Worker entry point. Routes, the cron sweeper, and the
 * per-account Durable Object class.
 */
import type { Env } from "./env";
import { Router, SECURITY_HEADERS, redirect, text } from "./core/http";
import { log } from "./core/log";
import { callback, disconnect, install, login } from "./routes/kit-oauth";
import { kitWebhook } from "./routes/kit-webhook";
import {
  connectionFields,
  connectionSecret,
  createConnection,
  deleteConnection,
  kitResources,
  me,
  retryRow,
  saveMapping,
  settingsPage,
} from "./routes/settings";
import { privacyPage, statusJson } from "./routes/status";
import { tallyWebhook } from "./routes/tally-webhook";
import { testExpireToken, testRun } from "./routes/test-hooks";
import { sweep } from "./scheduled";
import { APP_CSS } from "./ui/app-css";
import { SETTINGS_JS } from "./ui/settings-js";

export { AccountDO } from "./do/account";

const asset = (body: string, type: string) => () =>
  new Response(body, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=300", ...SECURITY_HEADERS } });

const router = new Router<Env>()
  .on("GET", "/", () => redirect("/settings"))
  .on("GET", "/healthz", () => text("ok"))
  .on("GET", "/kit/install", install)
  .on("GET", "/kit/callback", callback)
  .on("GET", "/login", login)
  .on("POST", "/disconnect", disconnect)
  .on("POST", "/hooks/tally/:connectionId", tallyWebhook)
  .on("POST", "/hooks/kit/:accountId", kitWebhook)
  .on("GET", "/settings", settingsPage)
  .on("GET", "/settings.js", asset(SETTINGS_JS, "application/javascript; charset=utf-8"))
  .on("GET", "/app.css", asset(APP_CSS, "text/css; charset=utf-8"))
  .on("GET", "/api/me", me)
  .on("POST", "/api/connections", createConnection)
  .on("GET", "/api/connections/:id/secret", connectionSecret)
  .on("DELETE", "/api/connections/:id", deleteConnection)
  .on("GET", "/api/connections/:id/fields", connectionFields)
  .on("PUT", "/api/connections/:id/mapping", saveMapping)
  .on("GET", "/api/kit/resources", kitResources)
  .on("POST", "/api/inbox/:connectionId/:submissionId/retry", retryRow)
  .on("GET", "/status.json", statusJson)
  .on("GET", "/privacy", () => privacyPage())
  .on("GET", "/api/test/runs/:runId", testRun)
  .on("POST", "/api/test/expire-token", testExpireToken);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await router.handle(req, env, ctx);
    } catch (e) {
      log("error", "unhandled", { route: new URL(req.url).pathname.split("/").slice(0, 3).join("/"), reason: e instanceof Error ? e.name : "unknown" });
      return text("Internal error", 500);
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await sweep(env);
  },
} satisfies ExportedHandler<Env>;
