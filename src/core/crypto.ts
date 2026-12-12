/**
 * Thin wrappers over Web Crypto (crypto.subtle), built into Workers.
 */

const encoder = new TextEncoder();

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? encoder.encode(data) : data;
}

async function hmac(
  secret: string,
  data: string | Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, toBytes(data)));
}

export async function hmacBase64(
  secret: string,
  data: string | Uint8Array,
): Promise<string> {
  return (await hmac(secret, data)).toBase64();
}

export async function hmacHex(
  secret: string,
  data: string | Uint8Array,
): Promise<string> {
  return (await hmac(secret, data)).toHex();
}

export async function sha256Hex(data: string): Promise<string> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(data)),
  ).toHex();
}

/** Constant-time string compare (Workers' crypto.subtle.timingSafeEqual needs equal lengths). */
export function safeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

/** 128 random bits as hex. */
export function randomToken(bytes = 16): string {
  return crypto.getRandomValues(new Uint8Array(bytes)).toHex();
}

/** HMAC-SHA256 of the normalised address, so logs and the ordering watermark never hold an email. */
export function emailHash(pepper: string, email: string): Promise<string> {
  return hmacHex(pepper, email.trim().toLowerCase());
}

async function aesKey(base64Key: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    Uint8Array.fromBase64(base64Key),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * AES-256-GCM. `context` is bound as additional authenticated data, so a blob
 * copied to another account or row fails to decrypt.
 */
export async function seal(
  base64Key: string,
  plaintext: string,
  context: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const params = {
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode(context),
  };
  const ciphertext = await crypto.subtle.encrypt(
    params,
    await aesKey(base64Key),
    encoder.encode(plaintext),
  );
  return `${iv.toBase64()}.${new Uint8Array(ciphertext).toBase64()}`;
}

export async function open(
  base64Key: string,
  sealed: string,
  context: string,
): Promise<string> {
  const [iv, ciphertext] = sealed.split(".");
  if (!iv || !ciphertext) throw new Error("not a sealed value");
  const params = {
    name: "AES-GCM",
    iv: Uint8Array.fromBase64(iv),
    additionalData: encoder.encode(context),
  };
  const plaintext = await crypto.subtle.decrypt(
    params,
    await aesKey(base64Key),
    Uint8Array.fromBase64(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}
