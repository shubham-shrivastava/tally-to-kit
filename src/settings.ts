/**
 * The JSON API behind the settings page (public/index.html). Every route
 * runs behind requireSession, so c.var.accountId is the signed-in Kit account.
 */
import { open, randomHex, seal } from "./crypto";
import { requeue } from "./deliver";
import { kitFor, listAll } from "./kit";
import { MappingSchema } from "./mapping";
import type { Ctx } from "./session";

const webhookUrl = (c: Ctx, connectionId: string) =>
  `${new URL(c.req.url).origin}/hooks/tally/${connectionId}`;

interface ConnectionRow {
  id: string;
  name: string;
  mapping_json: string | null;
  fields_json: string | null;
}

/** The account, its Tally forms with their mappings, and the 50 newest submissions. */
export async function me(c: Ctx): Promise<Response> {
  const db = c.env.DB;
  const id = c.var.accountId;
  const [account, connections, recent] = await db.batch([
    db.prepare("SELECT id, name, status FROM accounts WHERE id = ?").bind(id),
    db
      .prepare(
        "SELECT id, name, mapping_json, fields_json FROM connections WHERE account_id = ? ORDER BY created_at",
      )
      .bind(id),
    db
      .prepare(
        "SELECT connection_id, submission_id, status, reason, received_at FROM submissions WHERE account_id = ? ORDER BY received_at DESC LIMIT 50",
      )
      .bind(id),
  ]);
  return c.json({
    account: account?.results[0] ?? null,
    connections: (connections?.results as ConnectionRow[]).map((row) => ({
      id: row.id,
      name: row.name,
      webhook_url: webhookUrl(c, row.id),
      mapping: row.mapping_json ? JSON.parse(row.mapping_json) : null,
      fields: row.fields_json ? JSON.parse(row.fields_json) : [],
    })),
    recent: recent?.results,
  });
}

/** Tags, custom fields, sequences and forms in the creator's Kit account, for the mapping editor. */
export async function kitResources(c: Ctx): Promise<Response> {
  const kit = kitFor(c.env, c.var.accountId);
  try {
    const [tags, customFields, sequences, forms] = await Promise.all([
      listAll(kit, "/v4/tags", "tags"),
      listAll(kit, "/v4/custom_fields", "custom_fields"),
      listAll(kit, "/v4/sequences", "sequences"),
      listAll(kit, "/v4/forms", "forms"),
    ]);
    return c.json({ tags, customFields, sequences, forms });
  } catch {
    return c.json({ error: "kit_unavailable" }, 502);
  }
}

/** The form name sent by the settings page, trimmed to 80 characters ("" if none). */
async function nameFrom(c: Ctx): Promise<string> {
  const body = await c.req.json<{ name?: unknown }>().catch(() => null);
  return typeof body?.name === "string" ? body.name.trim().slice(0, 80) : "";
}

/** A new Tally form: its webhook URL and signing secret, to paste into Tally. */
export async function createConnection(c: Ctx): Promise<Response> {
  const name = (await nameFrom(c)) || "Tally form";
  const id = randomHex(16);
  const secret = randomHex(32);
  const sealed = await seal(c.env.ENCRYPTION_KEY, secret, `signing:${id}`);
  await c.env.DB.prepare(
    "INSERT INTO connections (id, account_id, name, signing_secret_enc, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, c.var.accountId, name, sealed, Date.now())
    .run();
  return c.json(
    { id, name, webhook_url: webhookUrl(c, id), signing_secret: secret },
    201,
  );
}

async function ownedConnection(c: Ctx) {
  return c.env.DB.prepare(
    "SELECT id, signing_secret_enc FROM connections WHERE id = ? AND account_id = ?",
  )
    .bind(c.req.param("id") ?? "", c.var.accountId)
    .first<{ id: string; signing_secret_enc: string }>();
}

export async function connectionSecret(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  const secret = await open(
    c.env.ENCRYPTION_KEY,
    connection.signing_secret_enc,
    `signing:${connection.id}`,
  );
  return c.json({ signing_secret: secret });
}

/** Renames one of the creator's forms. The name is only shown on the settings page. */
export async function renameConnection(c: Ctx): Promise<Response> {
  const name = await nameFrom(c);
  if (!name) return c.json({ error: "name_required" }, 400);
  const { meta } = await c.env.DB.prepare(
    "UPDATE connections SET name = ? WHERE id = ? AND account_id = ?",
  )
    .bind(name, c.req.param("id") ?? "", c.var.accountId)
    .run();
  if (!meta.changes) return c.json({ error: "not_found" }, 404);
  return c.json({ name });
}

/** Saves a mapping, then sends this form's parked submissions again. */
export async function saveMapping(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  const parsed = MappingSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json({ error: parsed.error.issues[0]?.message }, 400);
  await c.env.DB.prepare("UPDATE connections SET mapping_json = ? WHERE id = ?")
    .bind(JSON.stringify(parsed.data), connection.id)
    .run();
  const retried = await requeue(
    c.env,
    "connection_id = ? AND status = 'parked'",
    connection.id,
  );
  return c.json({ retried });
}

/** The Retry button: sends one submission again, unless it is already in Kit. */
export async function retrySubmission(c: Ctx): Promise<Response> {
  const connection = await ownedConnection(c);
  if (!connection) return c.json({ error: "not_found" }, 404);
  const retried = await requeue(
    c.env,
    "connection_id = ? AND submission_id = ? AND status != 'done'",
    connection.id,
    c.req.param("submissionId") ?? "",
  );
  return retried
    ? c.json({ ok: true })
    : c.json({ error: "already_done" }, 409);
}
