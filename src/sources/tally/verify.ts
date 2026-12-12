import { hmacBase64, safeEqual } from "../../core/crypto";

/**
 * Tally-Signature: base64 HMAC-SHA256 of the payload, keyed with the signing
 * secret (https://tally.so/help/webhooks). We sign the raw bytes as received.
 * TODO(probe T1): Tally's sample signs `JSON.stringify(req.body)`. Confirm
 * with a real delivery that the raw body matches; add nothing until a
 * recorded delivery proves otherwise.
 */
export async function verifyTallySignature(
  rawBody: Uint8Array,
  header: string | undefined,
  secret: string,
): Promise<boolean> {
  if (!header) return false;
  return safeEqual(header.trim(), await hmacBase64(secret, rawBody));
}
