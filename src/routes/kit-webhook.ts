/**
 * POST /hooks/kit/:accountId: Kit Webhooks 2.0 receiver.
 * Marks a connection mapping_broken as soon as Kit says a mapped tag, custom
 * field or sequence was deleted or disabled.
 */
import { hmacHex, open, safeEqual } from "../core/crypto";
import { log } from "../core/log";
import {
  MappingSchema,
  referencedResources,
  type Mapping,
} from "../core/mapping";
import { now } from "../core/runtime";
import type { Ctx } from "../core/session";

const TOLERANCE_SEC = 300;

/**
 * X-Kit-Signature: t=<unix>,v1=<hex>[,v1=<hex>], v1 = HMAC-SHA256 of
 * "{t}.{raw body}". Any v1 may match (secret rotation); a stale t is
 * rejected. https://developers.kit.com/webhooks/verifying-signatures.md
 */
export async function verifyKitSignature(
  raw: Uint8Array,
  header: string | undefined,
  secret: string,
  nowSec: number,
): Promise<boolean> {
  const parts = (header ?? "").split(",").map((p) => p.trim());
  const t = parts.find((p) => p.startsWith("t="))?.slice(2) ?? "";
  if (!/^\d+$/.test(t) || Math.abs(nowSec - Number(t)) > TOLERANCE_SEC)
    return false;
  const signed = new Uint8Array([...new TextEncoder().encode(`${t}.`), ...raw]);
  const expected = await hmacHex(secret, signed);
  return parts.some(
    (p) => p.startsWith("v1=") && safeEqual(p.slice(3).toLowerCase(), expected),
  );
}

interface KitEvent {
  id: string;
  type: string;
  data?: Record<string, { id?: number; key?: string } | undefined>;
}

export async function kitWebhook(c: Ctx): Promise<Response> {
  const accountId = Number(c.req.param("accountId"));
  const account = await c.env.DB.prepare(
    "SELECT kit_webhook_secret_enc FROM accounts WHERE id = ?",
  )
    .bind(accountId)
    .first<{ kit_webhook_secret_enc: string | null }>();
  if (!account?.kit_webhook_secret_enc) return c.text("Not found", 404);

  const raw = new Uint8Array(await c.req.arrayBuffer());
  const secret = await open(
    c.env.TOKEN_KEK,
    account.kit_webhook_secret_enc,
    `kitwebhook:${accountId}`,
  );
  if (
    !(await verifyKitSignature(
      raw,
      c.req.header("X-Kit-Signature"),
      secret,
      Math.floor(now() / 1000),
    ))
  ) {
    log("warn", "kit_signature_rejected", { account_id: accountId });
    return c.text("Invalid signature", 401);
  }
  let events: unknown;
  try {
    events = (JSON.parse(new TextDecoder().decode(raw)) as { events?: unknown })
      .events;
  } catch {
    return c.text("Bad payload", 400);
  }
  if (!Array.isArray(events)) return c.text("Bad payload", 400);
  for (const event of events as KitEvent[]) {
    if (await alreadySeen(c, event.id)) continue;
    // Act first, then record the id: if recording fails, Kit's retry acts
    // again, which is harmless (marking a mapping broken is idempotent).
    await markBrokenMappings(c, accountId, event);
    await c.env.DB.prepare(
      "INSERT INTO seen_kit_events (event_id, received_at) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING",
    )
      .bind(event.id, now())
      .run();
  }
  return c.text("OK", 200);
}

/** Dedupe on each event's UUID id, never on delivery_id (retries reuse it). */
async function alreadySeen(c: Ctx, eventId: string): Promise<boolean> {
  const row = await c.env.DB.prepare(
    "SELECT 1 FROM seen_kit_events WHERE event_id = ?",
  )
    .bind(eventId)
    .first();
  return row !== null;
}

/** Which mappings a resource event breaks, as a matcher plus the reason shown to the creator. */
function brokenBy(
  event: KitEvent,
): { matches: (m: Mapping) => boolean; reason: string } | null {
  const tagId = event.data?.tag?.id;
  const fieldKey = event.data?.custom_field?.key;
  const sequenceId = event.data?.sequence?.id;
  if (event.type === "tag.deleted" && tagId)
    return {
      matches: (m) => referencedResources(m).tagIds.includes(tagId),
      reason: `tag_deleted:${tagId}`,
    };
  if (event.type === "custom_field.deleted" && fieldKey)
    return {
      matches: (m) => referencedResources(m).fieldKeys.includes(fieldKey),
      reason: `custom_field_deleted:${fieldKey}`,
    };
  if (
    (event.type === "sequence.deleted" || event.type === "sequence.disabled") &&
    sequenceId
  ) {
    return {
      matches: (m) => m.sequenceId === sequenceId,
      reason: `${event.type.replace(".", "_")}:${sequenceId}`,
    };
  }
  return null;
}

async function markBrokenMappings(
  c: Ctx,
  accountId: number,
  event: KitEvent,
): Promise<void> {
  const rule = brokenBy(event);
  if (!rule) return;
  const rows = await c.env.DB.prepare(
    "SELECT c.id, m.json FROM connections c JOIN mappings m ON m.connection_id = c.id WHERE c.account_id = ?",
  )
    .bind(accountId)
    .all<{ id: string; json: string }>();
  for (const row of rows.results) {
    if (!rule.matches(MappingSchema.parse(JSON.parse(row.json)))) continue;
    await c.env.DB.prepare(
      "UPDATE connections SET status = 'mapping_broken', status_reason = ? WHERE id = ?",
    )
      .bind(rule.reason, row.id)
      .run();
    log("warn", "mapping_broken_by_kit_event", {
      account_id: accountId,
      connection_id: row.id,
    });
  }
}
