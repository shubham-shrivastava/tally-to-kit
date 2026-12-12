import { b64encode, hmacSha256, timingSafeEqualStr } from "../../core/crypto";
import type { VerifyResult } from "../types";

/**
 * Tally-Signature: base64 HMAC-SHA256 of the payload, keyed with the signing
 * secret (https://tally.so/help/webhooks).
 *
 * Tally's sample signs `JSON.stringify(req.body)` after Express parsed it. We
 * sign the raw bytes as received, which matches if Tally sends exactly the
 * `JSON.stringify` output.
 * TODO(probe T1): confirm with a real delivery to staging that HMAC over the
 * raw body matches. Only if a recorded delivery proves otherwise do we add a
 * re-serialised path; we do not guess one now.
 */
export async function verifyTallySignature(
  rawBody: Uint8Array,
  headers: Headers,
  secret: string | null,
  requireSignature: boolean,
): Promise<VerifyResult> {
  const header = headers.get("tally-signature");
  if (!secret) {
    // A connection without a secret only accepts unsigned deliveries when the
    // creator turned signatures off. Every connection we create has a secret.
    return requireSignature ? { ok: false, reason: "no_secret" } : { ok: true };
  }
  if (!header) return requireSignature ? { ok: false, reason: "missing_signature" } : { ok: true };
  const expected = b64encode(await hmacSha256(secret, rawBody));
  return timingSafeEqualStr(header.trim(), expected) ? { ok: true } : { ok: false, reason: "bad_signature" };
}
