/**
 * AES-256-GCM envelopes with a key version, HMAC helpers and a constant-time
 * compare. Everything is WebCrypto, so it runs in workerd without polyfills.
 */
import type { Env } from "../env";

const enc = new TextEncoder();

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64url(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return b64decode(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time compare of two byte strings. Length is not secret here. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  return timingSafeEqual(enc.encode(a), enc.encode(b));
}

async function hmacKey(secret: string | Uint8Array): Promise<CryptoKey> {
  const raw = typeof secret === "string" ? enc.encode(secret) : secret;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function hmacSha256(secret: string | Uint8Array, data: Uint8Array | string): Promise<Uint8Array> {
  const key = await hmacKey(secret);
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
}

export async function sha256Hex(data: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(data))));
}

/** Random id: `bytes` random bytes, base32 (lowercase, no padding). 16 bytes = 128 bits. */
export function randomId(bytes = 16): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function randomSecret(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

// ---------------------------------------------------------------------------
// AES-256-GCM envelope: "v<version>.<b64 iv>.<b64 ciphertext+tag>"
// The additional authenticated data binds a blob to its owner (an account id,
// or a connection and submission id), so a blob copied elsewhere fails to open.
// ---------------------------------------------------------------------------

export interface Keyring {
  current: number;
  keys: Map<number, Uint8Array>;
}

export function keyringFromEnv(env: Pick<Env, "TOKEN_KEK_V1" | "TOKEN_KEK_V2" | "TOKEN_KEK_CURRENT">): Keyring {
  const keys = new Map<number, Uint8Array>();
  if (env.TOKEN_KEK_V1) keys.set(1, b64decode(env.TOKEN_KEK_V1));
  if (env.TOKEN_KEK_V2) keys.set(2, b64decode(env.TOKEN_KEK_V2));
  const current = Number(env.TOKEN_KEK_CURRENT ?? "1");
  const key = keys.get(current);
  if (!key) throw new Error(`TOKEN_KEK_V${current} is not set`);
  for (const [v, k] of keys) {
    if (k.length !== 32) throw new Error(`TOKEN_KEK_V${v} must be 32 bytes, base64`);
  }
  return { current, keys };
}

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function seal(ring: Keyring, plaintext: string, aad: string): Promise<string> {
  const key = await aesKey(ring.keys.get(ring.current)!);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
    key,
    enc.encode(plaintext),
  );
  return `v${ring.current}.${b64encode(iv)}.${b64encode(new Uint8Array(ct))}`;
}

export function envelopeVersion(envelope: string): number {
  const m = /^v(\d+)\./.exec(envelope);
  if (!m) throw new Error("not an envelope");
  return Number(m[1]);
}

export async function open(ring: Keyring, envelope: string, aad: string): Promise<string> {
  const parts = envelope.split(".");
  if (parts.length !== 3) throw new Error("not an envelope");
  const version = envelopeVersion(envelope);
  const raw = ring.keys.get(version);
  if (!raw) throw new Error(`no key for envelope version ${version}`);
  const key = await aesKey(raw);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64decode(parts[1]!), additionalData: enc.encode(aad) },
    key,
    b64decode(parts[2]!),
  );
  return new TextDecoder().decode(pt);
}

/** HMAC-SHA256(email, pepper), hex. Lower-cased and trimmed first so one person is one hash. */
export async function emailHash(pepper: string, email: string): Promise<string> {
  return hex(await hmacSha256(pepper, email.trim().toLowerCase()));
}
