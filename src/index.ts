/**
 * Tally to Kit: the Worker. Pages under public/ are served as static assets;
 * everything below is the API, the Tally webhook, the queue consumers and a
 * daily clean-up.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { deliverBatch, failBatch, requeue } from "./deliver";
import type { Env, Job } from "./env";
import { callback, install, login } from "./oauth";
import { receiveTally } from "./receive";
import { requireSession, type AppEnv } from "./session";
import {
  connectionSecret,
  createConnection,
  kitResources,
  me,
  renameConnection,
  retrySubmission,
  saveMapping,
} from "./settings";

export { KitTokens } from "./tokens";

const app = new Hono<AppEnv>();

app.get("/kit/install", install);
app.get("/login", login);
app.get("/kit/callback", callback);

app.post(
  "/hooks/tally/:connectionId",
  bodyLimit({ maxSize: 256 * 1024 }),
  receiveTally,
);

app.use("/api/*", requireSession);
app.get("/api/me", me);
app.get("/api/kit/resources", kitResources);
app.post("/api/connections", createConnection);
app.patch("/api/connections/:id", renameConnection);
app.get("/api/connections/:id/secret", connectionSecret);
app.put("/api/connections/:id/mapping", saveMapping);
app.post(
  "/api/connections/:id/submissions/:submissionId/retry",
  retrySubmission,
);

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse(); // e.g. 413 from bodyLimit
  console.error("unhandled", err.name, err.message);
  return c.text("Internal error", 500);
});

/**
 * Daily. A submission still pending after a day has lost its queue message
 * (a Free-plan queue keeps one for 24 h), so it is queued again. Submissions
 * done or failed more than 30 days ago are deleted. Parked ones wait for the
 * creator.
 */
async function cleanUp(env: Env): Promise<void> {
  const dayAgo = Date.now() - 24 * 3600_000;
  await requeue(env, "status = 'pending' AND updated_at < ?", dayAgo);
  await env.DB.prepare(
    "DELETE FROM submissions WHERE status IN ('done', 'failed') AND updated_at < ?",
  )
    .bind(Date.now() - 30 * 24 * 3600_000)
    .run();
}

export default {
  fetch: app.fetch,
  queue: (batch: MessageBatch<Job>, env: Env) =>
    batch.queue === "tally-to-kit-failed"
      ? failBatch(batch, env)
      : deliverBatch(batch, env),
  scheduled: (_controller: ScheduledController, env: Env) => cleanUp(env),
} satisfies ExportedHandler<Env, Job>;
