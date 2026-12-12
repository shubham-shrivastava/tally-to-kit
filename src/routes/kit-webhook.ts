/**
 * POST /hooks/kit/:accountId: Kit Webhooks 2.0 receiver (build plan 1.7).
 * Marks a connection mapping_broken as soon as Kit says a mapped tag, custom
 * field or sequence was deleted or disabled.
 */
import type { Env } from "../env";
import { hex, hmacSha256, keyringFromEnv, open, timingSafeEqualStr } from "../core/crypto";
import { BodyTooLarge, readBodyCapped, text } from "../core/http";
import { log } from "../core/log";
import { referencedResources, type Mapping } from "../core/mapping";
import { now } from "../core/runtime";

export const KIT_SIGNATURE_TOLERANCE_SEC = 300;

/**
 * X-Kit-Signature: t=<unix>,v1=<hex>[,v1=<hex>]. v1 = HMAC-SHA256 of
 * "{t}.{raw body}" with the endpoint secret, hex. Any v1 may match (secret
 * rotation). Stale t is rejected. https://developers.kit.com/webhooks/verifying-signatures.md
 */
export async function verifyKitSignature(raw: Uint8Array, header: string | null, secret: string, nowSec: number): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.trim());
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  if (!t || !/^\d+$/.test(t) || Math.abs(nowSec - Number(t)) > KIT_SIGNATURE_TOLERANCE_SEC) return false;
  const signed = new Uint8Array(t.length + 1 + raw.length);
  signed.set(new TextEncoder().encode(`${t}.`), 0);
  signed.set(raw, t.length + 1);
  const expected = hex(await hmacSha256(secret, signed));
  let ok = false;
  for (const p of parts) {
    if (p.startsWith("v1=") && timingSafeEqualStr(p.slice(3).toLowerCase(), expected)) ok = true;
  }
  return ok;
}

interface KitEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export async function kitWebhook(req: Request, env: Env, _ctx: ExecutionContext, params: Record<string, string>): Promise<Response> {
  const accountId = Number(params.accountId);
  if (!Number.isInteger(accountId)) return text("Not found", 404);
  const acct = await env.DB.prepare("SELECT kit_webhook_secret_enc FROM accounts WHERE id = ?").bind(accountId).first<{ kit_webhook_secret_enc: string | null }>();
  if (!acct?.kit_webhook_secret_enc) return text("Not found", 404);

  let raw: Uint8Array;
  try {
    raw = await readBodyCapped(req, 2 * 1024 * 1024);
  } catch (e) {
    if (e instanceof BodyTooLarge) return text("Payload too large", 413);
    throw e;
  }
  const secret = await open(keyringFromEnv(env), acct.kit_webhook_secret_enc, `kitwebhook:${accountId}`);
  if (!(await verifyKitSignature(raw, req.headers.get("X-Kit-Signature"), secret, Math.floor(now() / 1000)))) {
    log("warn", "kit_signature_rejected", { route: "/hooks/kit", account_id: accountId });
    return text("Invalid signature", 401);
  }
  let body: { events?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return text("Bad payload", 400);
  }
  const events = Array.isArray(body.events) ? (body.events as KitEvent[]) : [];
  let handled = 0;
  for (const ev of events) {
    if (typeof ev?.id !== "string" || typeof ev.type !== "string") continue;
    // Dedupe on the event's UUID id, never on delivery_id (retries reuse it,
    // and two endpoints on one URL send the same event ids).
    const ins = await env.DB.prepare("INSERT INTO seen_kit_events (event_id, received_at) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING")
      .bind(ev.id, now())
      .run();
    if ((ins.meta?.changes ?? 0) === 0) {
      log("info", "kit_event_duplicate", { account_id: accountId });
      continue;
    }
    handled += await applyKitEvent(env, accountId, ev);
  }
  return text(`OK ${handled}`, 200);
}

async function applyKitEvent(env: Env, accountId: number, ev: KitEvent): Promise<number> {
  let match: (m: Mapping) => boolean;
  let reason: string;
  const d = ev.data ?? {};
  if (ev.type === "tag.deleted") {
    const id = (d.tag as { id?: number } | undefined)?.id;
    if (typeof id !== "number") return 0;
    match = (m) => referencedResources(m).tagIds.includes(id);
    reason = `tag_deleted:${id}`;
  } else if (ev.type === "custom_field.deleted") {
    const key = (d.custom_field as { key?: string } | undefined)?.key;
    if (typeof key !== "string") return 0;
    match = (m) => referencedResources(m).fieldKeys.includes(key);
    reason = `custom_field_deleted:${key}`;
  } else if (ev.type === "sequence.deleted" || ev.type === "sequence.disabled") {
    const id = (d.sequence as { id?: number } | undefined)?.id;
    if (typeof id !== "number") return 0;
    match = (m) => referencedResources(m).sequenceId === id;
    reason = `${ev.type.replace(".", "_")}:${id}`;
  } else {
    return 0;
  }
  const rows = await env.DB.prepare(
    "SELECT c.id AS id, m.json AS json FROM connections c JOIN mappings m ON m.connection_id = c.id WHERE c.account_id = ? AND c.status != 'deleted'",
  )
    .bind(accountId)
    .all<{ id: string; json: string }>();
  let n = 0;
  for (const r of rows.results ?? []) {
    if (!match(JSON.parse(r.json) as Mapping)) continue;
    await env.DB.prepare("UPDATE connections SET status = 'mapping_broken', status_reason = ? WHERE id = ?").bind(reason, r.id).run();
    log("warn", "mapping_broken_by_kit_event", { account_id: accountId, connection_id: r.id, reason: reason.split(":")[0] });
    n++;
  }
  return n;
}
