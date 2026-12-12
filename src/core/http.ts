/**
 * Small HTTP helpers: a router, signed cookies, body reading with a hard cap.
 */
import { b64url, b64urlDecode, hmacSha256, timingSafeEqual } from "./crypto";
import { now } from "./runtime";

export type Handler<E> = (req: Request, env: E, ctx: ExecutionContext, params: Record<string, string>) => Promise<Response> | Response;

export class Router<E> {
  private routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler<E> }> = [];

  on(method: string, path: string, handler: Handler<E>): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      "^" +
        path.replace(/\//g, "\\/").replace(/:([A-Za-z]+)/g, (_m, k: string) => {
          keys.push(k);
          return "([^/]+)";
        }) +
        "$",
    );
    this.routes.push({ method, pattern, keys, handler });
    return this;
  }

  async handle(req: Request, env: E, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.pattern.exec(url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method && !(r.method === "GET" && req.method === "HEAD")) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
      return r.handler(req, env, ctx, params);
    }
    return pathMatched ? text("Method not allowed", 405) : text("Not found", 404);
  }
}

export function text(body: string, status = 200, headers: HeadersInit = {}): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
}

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
}

export function redirect(location: string, headers: Record<string, string | string[]> = {}): Response {
  const h = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const [k, v] of Object.entries(headers)) for (const one of Array.isArray(v) ? v : [v]) h.append(k, one);
  return new Response(null, { status: 302, headers: h });
}

export class BodyTooLarge extends Error {}

/** Reads the body as bytes and stops as soon as it passes `limit`; Content-Length is not trusted. */
export async function readBodyCapped(req: Request, limit: number): Promise<Uint8Array> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Signed cookies: base64url(JSON payload) + "." + base64url(HMAC-SHA256)
// ---------------------------------------------------------------------------

export async function signValue(secret: string, payload: Record<string, unknown>): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const mac = b64url(await hmacSha256(secret, body));
  return `${body}.${mac}`;
}

export async function verifyValue<T extends { exp: number }>(secret: string, value: string | null): Promise<T | null> {
  if (!value) return null;
  const [body, mac] = value.split(".");
  if (!body || !mac) return null;
  const expected = await hmacSha256(secret, body);
  let given: Uint8Array;
  try {
    given = b64urlDecode(mac);
  } catch {
    return null;
  }
  if (!timingSafeEqual(expected, given)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as T;
    if (typeof payload.exp !== "number" || payload.exp < now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getCookie(req: Request, name: string): string | null {
  const header = req.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export function setCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export function clearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export const SESSION_COOKIE = "t2k_session";
export const OAUTH_COOKIE = "t2k_oauth";
export const SESSION_TTL_SEC = 12 * 3600;
export const OAUTH_TTL_SEC = 10 * 60;

export interface Session {
  a: number; // Kit account id
  exp: number;
}

export async function readSession(req: Request, secret: string): Promise<Session | null> {
  return verifyValue<Session>(secret, getCookie(req, SESSION_COOKIE));
}

/** Rejects cross-site writes: SameSite=Lax already blocks the cookie on cross-site POSTs; this also checks Origin. */
export function sameOrigin(req: Request, publicUrl: string): boolean {
  const origin = req.headers.get("Origin");
  if (!origin) return req.method === "GET" || req.method === "HEAD";
  return origin === new URL(publicUrl).origin;
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
