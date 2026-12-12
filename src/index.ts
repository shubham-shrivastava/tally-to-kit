/**
 * Tally to Kit: Worker entry point. Routes (Hono), the cron sweeper, and the
 * per-account Durable Object class.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { log } from "./core/log";
import { SECURITY_HEADERS, requireSession, type AppEnv } from "./core/session";
import type { Env } from "./env";
import { callback, disconnect, install, login } from "./routes/kit-oauth";
import { kitWebhook } from "./routes/kit-webhook";
import {
  connectionFields,
  connectionSecret,
  createConnection,
  kitResources,
  me,
  retryRow,
  saveMapping,
  settingsPage,
} from "./routes/settings";
import { privacyPage, statusJson } from "./routes/status";
import { MAX_BODY_BYTES, tallyWebhook } from "./routes/tally-webhook";
import {
  requireTestToken,
  testExpireToken,
  testRun,
} from "./routes/test-hooks";
import { sweep } from "./scheduled";
import { APP_CSS } from "./ui/app-css";
import { SETTINGS_JS } from "./ui/settings-js";

export { AccountDO } from "./do/account";

const app = new Hono<AppEnv>();

const asset = (body: string, type: string) => () =>
  new Response(body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "public, max-age=300",
      ...SECURITY_HEADERS,
    },
  });

app.get("/", (c) => c.redirect("/settings"));
app.get("/healthz", (c) => c.text("ok"));
app.get("/status.json", statusJson);
app.get("/privacy", () => privacyPage());

app.get("/kit/install", install);
app.get("/kit/callback", callback);
app.get("/login", login);
app.post("/disconnect", disconnect);

app.post(
  "/hooks/tally/:connectionId",
  bodyLimit({ maxSize: MAX_BODY_BYTES }),
  tallyWebhook,
);
app.post(
  "/hooks/kit/:accountId",
  bodyLimit({ maxSize: 2 * 1024 * 1024 }),
  kitWebhook,
);

app.get("/settings", settingsPage);
app.get(
  "/settings.js",
  asset(SETTINGS_JS, "application/javascript; charset=utf-8"),
);
app.get("/app.css", asset(APP_CSS, "text/css; charset=utf-8"));

app.use("/api/test/*", requireTestToken);
app.get("/api/test/runs/:runId", testRun);
app.post("/api/test/expire-token", testExpireToken);

app.use("/api/*", requireSession);
app.get("/api/me", me);
app.get("/api/kit/resources", kitResources);
app.post("/api/connections", createConnection);
app.get("/api/connections/:id/secret", connectionSecret);
app.get("/api/connections/:id/fields", connectionFields);
app.put("/api/connections/:id/mapping", saveMapping);
app.post("/api/connections/:id/inbox/:submissionId/retry", retryRow);

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  log("error", "unhandled", { reason: err.name });
  return c.text("Internal error", 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await sweep(env);
  },
} satisfies ExportedHandler<Env>;
