/**
 * The creator's mapping page (Kit "App settings URL") and its JSON API.
 * Every /api route runs behind requireSession, so c.var.accountId is the
 * signed-in Kit account.
 */
import { open, randomToken, seal } from "../core/crypto";
import {
  addEvent,
  getConnection,
  getMapping,
  unparkConnectionRows,
} from "../core/db";
import { log } from "../core/log";
import {
  CHOICE_TYPES,
  MappingSchema,
  UNSUPPORTED_TYPES,
  referencedResources,
  type Mapping,
} from "../core/mapping";
import { now } from "../core/runtime";
import { readSession, type Ctx } from "../core/session";
import type { KitResources } from "../do/account";
import { isPerOptionCheckboxEntry, parseTally } from "../sources/tally/parse";
import { escapeHtml, page } from "../ui/page";
import { accountStub } from "./kit-oauth";

export async function settingsPage(c: Ctx): Promise<Response> {
  if (!(await readSession(c))) {
    return page(
      "Sign in",
      `<p>Tally to Kit turns every Tally form submission into a Kit subscriber, with tags and custom fields, exactly once.</p>
<p><a class="button" href="/login">Sign in with Kit</a></p>`,
    );
  }
  const notice =
    c.req.query("installed") === "1"
      ? '<p class="notice">Connected to Kit. Add a Tally form below.</p>'
      : "";
  return page(
    "Settings",
    `${notice}<div id="app" data-public-url="${escapeHtml(c.env.PUBLIC_URL)}"><p>Loading...</p></div>`,
    200,
    ["/settings.js"],
  );
}

async function ownedConnection(c: Ctx) {
  const connection = await getConnection(c.env.DB, c.req.param("id") ?? "");
  return connection?.account_id === c.var.accountId ? connection : null;
}

const webhookUrl = (c: Ctx, connectionId: string) =>
  `${c.env.PUBLIC_URL}/hooks/tally/${connectionId}`;

export async function me(c: Ctx): Promise<Response> {
  const db = c.env.DB;
  const account = await db
    .prepare(
      "SELECT id, name, plan_type, on_trial, trial_lapse_date, status, status_reason, kit_webhook_endpoint_id IS NOT NULL AS kit_webhooks FROM accounts WHERE id = ?",
    )
    .bind(c.var.accountId)
    .first();
  const connections = await db
    .prepare(
      "SELECT c.id, c.name, c.status, c.status_reason, m.version, m.json FROM connections c LEFT JOIN mappings m ON m.connection_id = c.id WHERE c.account_id = ? ORDER BY c.created_at",
    )
    .bind(c.var.accountId)
    .all<{
      id: string;
      name: string;
      status: string;
      status_reason: string | null;
      version: number | null;
      json: string | null;
    }>();
  const recent = await db
    .prepare(
      "SELECT connection_id, submission_id, status, park_reason, outcome, attempts, received_at FROM inbox WHERE account_id = ? ORDER BY received_at DESC LIMIT 50",
    )
    .bind(c.var.accountId)
    .all();
  return c.json({
    account,
    connections: connections.results.map(({ json, version, ...conn }) => ({
      ...conn,
      webhook_url: webhookUrl(c, conn.id),
      mapping: json ? { version, ...(JSON.parse(json) as Mapping) } : null,
    })),
    recent: recent.results,
  });
}

export async function createConnection(c: Ctx): Promise<Response> {
  const body = await c.req
    .json<{ name?: unknown }>()
    .catch(() => ({ name: undefined }));
  const name =
    typeof body.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 80)
      : "Tally form";
  const id = randomToken(); // 128 random bits; part of the webhook URL
  const secret = randomToken(32);
  await c.env.DB.prepare(
    "INSERT INTO connections (id, account_id, name, signing_secret_enc, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      c.var.accountId,
      name,
      await seal(c.env.TOKEN_KEK, secret, `signing:${id}`),
      now(),
    )
    .run();
  log("info", "connection_created", {
    account_id: c.var.accountId,
    connection_id: id,
  });
  return c.json(
    { id, name, webhook_url: webhookUrl(c, id), signing_secret: secret },
    201,
  );
}

export async function connectionSecret(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  return c.json({
    signing_secret: await open(
      c.env.TOKEN_KEK,
      connection.signing_secret_enc,
      `signing:${connection.id}`,
    ),
  });
}

/** Fields of the newest submission, so a creator can map without giving us a Tally API key. */
export async function connectionFields(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  const latest = await c.env.DB.prepare(
    "SELECT submission_id, payload_enc FROM inbox WHERE connection_id = ? AND payload_enc IS NOT NULL ORDER BY received_at DESC LIMIT 1",
  )
    .bind(connection.id)
    .first<{ submission_id: string; payload_enc: string }>();
  if (!latest) return c.json({ fields: [] });
  const raw = await open(
    c.env.TOKEN_KEK,
    latest.payload_enc,
    `${connection.id}:${latest.submission_id}`,
  );
  const parsed = parseTally(new TextEncoder().encode(raw));
  const all = parsed.ok ? parsed.submission.fields : [];
  // Labels and option texts only; the answers stay out of the page.
  const fields = all
    .filter((f) => !isPerOptionCheckboxEntry(f, all))
    .map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      options: f.options ?? null,
      supported: !UNSUPPORTED_TYPES.has(f.type),
      choice: CHOICE_TYPES.has(f.type),
    }));
  return c.json({ fields });
}

export async function kitResources(c: Ctx): Promise<Response> {
  try {
    return c.json(await accountStub(c.env, c.var.accountId).listResources());
  } catch {
    return c.json({ error: "kit_unavailable" }, 502);
  }
}

/** Kit resources a mapping points at that do not exist (or cannot be used) right now. */
export function missingResources(
  mapping: Mapping,
  kit: KitResources,
): string[] {
  const refs = referencedResources(mapping);
  const missing = [
    ...refs.tagIds
      .filter((id) => !kit.tags.some((t) => t.id === id))
      .map((id) => `tag:${id}`),
    ...refs.fieldKeys
      .filter((key) => !kit.customFields.some((f) => f.key === key))
      .map((key) => `custom_field:${key}`),
  ];
  const sequence = kit.sequences.find((s) => s.id === refs.sequenceId);
  if (refs.sequenceId && sequence?.active !== true)
    missing.push(`sequence:${refs.sequenceId}`);
  const form = kit.forms.find((f) => f.id === refs.formId);
  if (refs.formId && (!form || form.archived))
    missing.push(`form:${refs.formId}`);
  return missing;
}

/** Saves a mapping after checking it against the creator's Kit account, then retries parked rows. */
export async function saveMapping(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  const parsed = MappingSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json(
      { error: "invalid_mapping", detail: parsed.error.issues[0]?.message },
      400,
    );

  const stub = accountStub(c.env, c.var.accountId);
  const kit = await stub.listResources().catch(() => null);
  if (!kit) return c.json({ error: "kit_unavailable" }, 502);
  const missing = missingResources(parsed.data, kit);
  if (missing.length)
    return c.json({ error: "kit_resources_missing", missing }, 422);

  const version =
    ((await getMapping(c.env.DB, connection.id))?.version ?? 0) + 1;
  const at = now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO mappings (connection_id, version, json, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (connection_id) DO UPDATE SET version = ?2, json = ?3, updated_at = ?4",
    ).bind(connection.id, version, JSON.stringify(parsed.data), at),
    c.env.DB.prepare(
      "UPDATE connections SET status = 'active', status_reason = NULL WHERE id = ?",
    ).bind(connection.id),
  ]);
  const unparked = await unparkConnectionRows(c.env.DB, connection.id, at);
  await addEvent(c.env.DB, {
    ts: at,
    kind: "mapping_saved",
    account_id: c.var.accountId,
    connection_id: connection.id,
  });
  if (unparked) await stub.enqueue(c.var.accountId);
  return c.json({ version, unparked });
}

/** One-click retry for a parked or failed row. */
export async function retryRow(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  const res = await c.env.DB.prepare(
    "UPDATE inbox SET status = 'pending', park_reason = NULL, attempts = 0, first_attempt_at = NULL, next_attempt_at = ? WHERE connection_id = ? AND submission_id = ? AND status IN ('parked', 'failed')",
  )
    .bind(now(), connection.id, c.req.param("submissionId") ?? "")
    .run();
  if (res.meta.changes === 0) return c.json({ error: "not_retryable" }, 409);
  await accountStub(c.env, c.var.accountId).enqueue(c.var.accountId);
  return c.json({ ok: true });
}
