/**
 * Encryption at rest with Web Crypto (AES-256-GCM), built into Workers.
 * `context` is bound as additional authenticated data, so a value copied to
 * another row or account fails to decrypt.
 */
const encoder = new TextEncoder();

function aesKey(base64Key: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    Uint8Array.fromBase64(base64Key),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(
  base64Key: string,
  plaintext: string,
  context: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(context);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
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
  const [iv = "", ciphertext = ""] = sealed.split(".");
  const additionalData = encoder.encode(context);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: Uint8Array.fromBase64(iv), additionalData },
    await aesKey(base64Key),
    Uint8Array.fromBase64(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}

/** Random bytes as hex, for connection ids and signing secrets. */
export function randomHex(bytes: number): string {
  return crypto.getRandomValues(new Uint8Array(bytes)).toHex();
}
