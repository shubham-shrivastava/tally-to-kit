/**
 * The creator's mapping page (Kit "App settings URL") and its JSON API
 * (build plan 3.8). Server-rendered shell, one small same-origin script.
 */
import type { Env } from "../env";
import { keyringFromEnv, open, randomId, randomSecret, seal } from "../core/crypto";
import { addEvent, getConnection, getMapping, unparkConnectionRows, type ConnectionRow } from "../core/db";
import { json, readSession, sameOrigin, text, type Session } from "../core/http";
import { log } from "../core/log";
import { CHOICE_TYPES, UNSUPPORTED_TYPES, referencedResources, validateMappingShape } from "../core/mapping";
import { now } from "../core/runtime";
import type { KitResources } from "../do/account";
import { isPerOptionCheckboxEntry, parseTally } from "../sources/tally/parse";
import { escapeHtml, page } from "../ui/page";
import { accountStub } from "./kit-oauth";

type Authed = (req: Request, env: Env, session: Session, params: Record<string, string>) => Promise<Response>;

/** Session required; writes must also be same-origin. */
export function authed(fn: Authed) {
  return async (req: Request, env: Env, _ctx: ExecutionContext, params: Record<string, string>): Promise<Response> => {
    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req, env.PUBLIC_URL)) return text("Forbidden", 403);
    const session = await readSession(req, env.SESSION_SECRET);
    if (!session) return json({ error: "sign_in_required" }, 401);
    return fn(req, env, session, params);
  };
}

export async function settingsPage(req: Request, env: Env): Promise<Response> {
  const session = await readSession(req, env.SESSION_SECRET);
  if (!session) {
    return page(
      "Sign in",
      `<p>Tally to Kit turns every Tally form submission into a Kit subscriber, with tags and custom fields, exactly once.</p>
<p><a class="button" href="/login">Sign in with Kit</a></p>`,
    );
  }
  const installed = new URL(req.url).searchParams.get("installed") === "1";
  return page(
    "Settings",
    `${installed ? '<p class="notice">Connected to Kit. Add a Tally form below.</p>' : ""}
<div id="app" data-public-url="${escapeHtml(env.PUBLIC_URL)}"><p>Loading...</p></div>`,
    200,
    ["/settings.js"],
  );
}

async function ownedConnection(env: Env, session: Session, id: string): Promise<ConnectionRow | null> {
  const c = await getConnection(env.DB, id);
  return c && c.account_id === session.a && c.status !== "deleted" ? c : null;
}

export const me = authed(async (_req, env, session) => {
  const account = await env.DB.prepare(
    "SELECT id, name, plan_type, on_trial, trial_lapse_date, status, status_reason, kit_webhook_endpoint_id FROM accounts WHERE id = ?",
  )
    .bind(session.a)
    .first<Record<string, unknown>>();
  if (!account) return json({ error: "sign_in_required" }, 401);
  const conns = await env.DB.prepare(
    "SELECT c.id, c.name, c.status, c.status_reason, c.require_signature, c.created_at, m.version AS mapping_version, m.json AS mapping_json FROM connections c LEFT JOIN mappings m ON m.connection_id = c.id WHERE c.account_id = ? AND c.status != 'deleted' ORDER BY c.created_at",
  )
    .bind(session.a)
    .all<Record<string, unknown>>();
  const recent = await env.DB.prepare(
    "SELECT connection_id, submission_id, status, park_reason, outcome, attempts, received_at, done_at, next_attempt_at FROM inbox WHERE account_id = ? ORDER BY received_at DESC LIMIT 50",
  )
    .bind(session.a)
    .all<Record<string, unknown>>();
  return json({
    account: { ...account, kit_webhooks: account.kit_webhook_endpoint_id != null },
    connections: (conns.results ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      status_reason: c.status_reason,
      require_signature: c.require_signature === 1,
      webhook_url: `${env.PUBLIC_URL}/hooks/tally/${c.id}`,
      mapping: c.mapping_json ? { version: c.mapping_version, ...JSON.parse(c.mapping_json as string) } : null,
    })),
    recent: recent.results ?? [],
  });
});

export const createConnection = authed(async (req, env, session) => {
  const body = (await req.json().catch(() => ({}))) as { name?: unknown };
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : "Tally form";
  const id = randomId(16); // 128 bits; part of the webhook URL
  const secret = randomSecret(32);
  const enc = await seal(keyringFromEnv(env), secret, `signing:${id}`);
  await env.DB.prepare("INSERT INTO connections (id, account_id, source, name, signing_secret_enc, require_signature, status, created_at) VALUES (?, ?, 'tally', ?, ?, 1, 'active', ?)")
    .bind(id, session.a, name, enc, now())
    .run();
  log("info", "connection_created", { account_id: session.a, connection_id: id });
  return json({ id, name, webhook_url: `${env.PUBLIC_URL}/hooks/tally/${id}`, signing_secret: secret }, 201);
});

export const connectionSecret = authed(async (_req, env, session, params) => {
  const c = await ownedConnection(env, session, params.id ?? "");
  if (!c || !c.signing_secret_enc) return json({ error: "not_found" }, 404);
  return json({ signing_secret: await open(keyringFromEnv(env), c.signing_secret_enc, `signing:${c.id}`) });
});

export const deleteConnection = authed(async (_req, env, session, params) => {
  const c = await ownedConnection(env, session, params.id ?? "");
  if (!c) return json({ error: "not_found" }, 404);
  await env.DB.prepare("UPDATE connections SET status = 'deleted' WHERE id = ?").bind(c.id).run();
  return json({ ok: true });
});

/** Fields of the newest submission, so a creator can map without a Tally API key (connection mode A). */
export const connectionFields = authed(async (_req, env, session, params) => {
  const c = await ownedConnection(env, session, params.id ?? "");
  if (!c) return json({ error: "not_found" }, 404);
  const row = await env.DB.prepare(
    "SELECT submission_id, payload_enc, received_at FROM inbox WHERE connection_id = ? AND payload_enc IS NOT NULL ORDER BY received_at DESC LIMIT 1",
  )
    .bind(c.id)
    .first<{ submission_id: string; payload_enc: string; received_at: number }>();
  if (!row) return json({ fields: [], received_at: null });
  const raw = await open(keyringFromEnv(env), row.payload_enc, `${c.id}:${row.submission_id}`);
  const parsed = parseTally(new TextEncoder().encode(raw));
  if (!parsed.ok) return json({ fields: [], received_at: row.received_at });
  const all = parsed.submission.fields;
  return json({
    received_at: row.received_at,
    // Labels and option texts are shown to the creator; values are not.
    fields: all
      .filter((f) => !isPerOptionCheckboxEntry(f, all))
      .map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        options: f.options ?? null,
        supported: !UNSUPPORTED_TYPES.has(f.type),
        choice: CHOICE_TYPES.has(f.type),
      })),
  });
});

export const kitResources = authed(async (_req, env, session) => {
  try {
    return json(await accountStub(env, session.a).listResources());
  } catch (e) {
    return json({ error: "kit_unavailable", detail: e instanceof Error ? e.message.slice(0, 200) : "unknown" }, 502);
  }
});

/** Saves a mapping after checking every referenced tag, field, sequence and form exists in Kit right now. */
export const saveMapping = authed(async (req, env, session, params) => {
  const c = await ownedConnection(env, session, params.id ?? "");
  if (!c) return json({ error: "not_found" }, 404);
  const shape = validateMappingShape(await req.json().catch(() => null));
  if (!shape.ok) return json({ error: "invalid_mapping", detail: shape.error }, 400);
  const mapping = shape.mapping;

  let resources: KitResources;
  try {
    resources = await accountStub(env, session.a).listResources();
  } catch (e) {
    return json({ error: "kit_unavailable", detail: e instanceof Error ? e.message.slice(0, 200) : "unknown" }, 502);
  }
  const refs = referencedResources(mapping);
  const missing: string[] = [];
  for (const id of refs.tagIds) if (!resources.tags.some((t) => t.id === id)) missing.push(`tag:${id}`);
  for (const key of refs.fieldKeys) if (!resources.customFields.some((f) => f.key === key)) missing.push(`custom_field:${key}`);
  if (refs.sequenceId !== null) {
    const s = resources.sequences.find((x) => x.id === refs.sequenceId);
    if (!s) missing.push(`sequence:${refs.sequenceId}`);
    else if (s.active === false) missing.push(`sequence_inactive:${refs.sequenceId}`);
  }
  if (refs.formId !== null) {
    const f = resources.forms.find((x) => x.id === refs.formId);
    if (!f) missing.push(`form:${refs.formId}`);
    else if (f.archived === true) missing.push(`form_archived:${refs.formId}`);
  }
  if (missing.length) return json({ error: "kit_resources_missing", missing }, 422);

  const prev = await getMapping(env.DB, c.id);
  const version = (prev?.version ?? 0) + 1;
  const at = now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO mappings (connection_id, version, json, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (connection_id) DO UPDATE SET version = excluded.version, json = excluded.json, updated_at = excluded.updated_at",
    ).bind(c.id, version, JSON.stringify(mapping), at),
    env.DB.prepare("UPDATE connections SET status = 'active', status_reason = NULL WHERE id = ?").bind(c.id),
  ]);
  const unparked = await unparkConnectionRows(env.DB, c.id, at);
  await addEvent(env.DB, { ts: at, kind: "mapping_saved", account_id: session.a, connection_id: c.id, detail: `v${version}` });
  if (unparked) await accountStub(env, session.a).enqueue(session.a);
  return json({ version, unparked });
});

/** One-click retry for a parked or failed row. */
export const retryRow = authed(async (_req, env, session, params) => {
  const c = await ownedConnection(env, session, params.connectionId ?? "");
  if (!c) return json({ error: "not_found" }, 404);
  const res = await env.DB.prepare(
    "UPDATE inbox SET status = 'pending', park_reason = NULL, attempts = 0, first_attempt_at = NULL, next_attempt_at = ? WHERE connection_id = ? AND submission_id = ? AND status IN ('parked', 'failed')",
  )
    .bind(now(), c.id, params.submissionId ?? "")
    .run();
  if ((res.meta?.changes ?? 0) === 0) return json({ error: "not_retryable" }, 409);
  await accountStub(env, session.a).enqueue(session.a);
  return json({ ok: true });
});
