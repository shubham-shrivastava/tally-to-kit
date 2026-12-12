/**
 * Tally webhooks: signature check and payload shape
 * (https://tally.so/help/webhooks).
 */
import { z } from "zod";

const encoder = new TextEncoder();

/** Tally-Signature is the base64 HMAC-SHA256 of the body, keyed with the signing secret. */
export async function verifyTallySignature(
  body: ArrayBuffer,
  header: string | undefined,
  secret: string,
): Promise<boolean> {
  if (!header) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  try {
    const signature = Uint8Array.fromBase64(header.trim());
    // crypto.subtle.verify compares in constant time.
    return await crypto.subtle.verify("HMAC", key, signature, body);
  } catch {
    return false; // not base64
  }
}

const TallyField = z.object({
  key: z.string(),
  label: z.string().catch(""),
  type: z.string(),
  value: z.unknown(),
  options: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
});

const TallyWebhook = z.object({
  eventType: z.literal("FORM_RESPONSE"),
  data: z.object({
    submissionId: z.string().min(1),
    formId: z.string().optional(),
    fields: z.array(TallyField),
  }),
});

export type TallyField = z.infer<typeof TallyField>;
export type TallySubmission = z.infer<typeof TallyWebhook>["data"];

/** The submission inside a webhook body, or null if the body is not one. */
export function parseTally(text: string): TallySubmission | null {
  try {
    return TallyWebhook.parse(JSON.parse(text)).data;
  } catch {
    return null;
  }
}

/**
 * Hash of the answers only. Tally's retries carry a new eventId and new signed
 * PDF links, so those are left out: same answers, same hash.
 */
export async function answersHash(sub: TallySubmission): Promise<string> {
  const answers = JSON.stringify(sub.fields.map((f) => [f.key, f.value]));
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(answers));
  return new Uint8Array(digest).toHex();
}

/**
 * A ticked checkbox question arrives twice: one entry whose value is the list
 * of ticked option ids, plus one true/false entry per option with key
 * `<question key>_<option id>`. This finds the per-option copies.
 */
export function isPerOptionCheckbox(
  field: TallyField,
  all: TallyField[],
): boolean {
  return (
    field.type === "CHECKBOXES" &&
    typeof field.value === "boolean" &&
    all.some(
      (other) =>
        other.type === "CHECKBOXES" &&
        Array.isArray(other.value) &&
        field.key.startsWith(`${other.key}_`),
    )
  );
}
