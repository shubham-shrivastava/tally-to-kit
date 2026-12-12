/**
 * Signed cookies (Hono's HMAC-signed cookie helpers) for the creator's session
 * and the OAuth state. The payload carries its own expiry, checked on read.
 */
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { Env } from "../env";
import { now } from "./runtime";

export type AppEnv = { Bindings: Env; Variables: { accountId: number } };
export type Ctx = Context<AppEnv>;

export const SESSION_COOKIE = "t2k_session";
export const OAUTH_COOKIE = "t2k_oauth";
const SESSION_TTL_SEC = 12 * 3600;
const OAUTH_TTL_SEC = 10 * 60;

const cookieOptions = (maxAge: number) => ({
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "Lax" as const,
  maxAge,
});

async function writeSigned(
  c: Ctx,
  name: string,
  payload: object,
  ttlSec: number,
): Promise<void> {
  const value = JSON.stringify({ ...payload, exp: now() + ttlSec * 1000 });
  await setSignedCookie(
    c,
    name,
    value,
    c.env.SESSION_SECRET,
    cookieOptions(ttlSec),
  );
}

async function readSigned<T>(c: Ctx, name: string): Promise<T | null> {
  const value = await getSignedCookie(c, c.env.SESSION_SECRET, name);
  if (!value) return null;
  const payload = JSON.parse(value) as T & { exp: number };
  return payload.exp > now() ? payload : null;
}

export interface Session {
  accountId: number;
}

export const startSession = (c: Ctx, accountId: number) =>
  writeSigned(c, SESSION_COOKIE, { accountId }, SESSION_TTL_SEC);
export const readSession = (c: Ctx) => readSigned<Session>(c, SESSION_COOKIE);
export const endSession = (c: Ctx) =>
  deleteCookie(c, SESSION_COOKIE, { path: "/" });

export interface OAuthState {
  state: string;
  /** Kit's `redirect`, to send the creator back to at the end. */
  kitRedirect: string | null;
}

export const saveOAuthState = (c: Ctx, s: OAuthState) =>
  writeSigned(c, OAUTH_COOKIE, s, OAUTH_TTL_SEC);
export const readOAuthState = (c: Ctx) =>
  readSigned<OAuthState>(c, OAUTH_COOKIE);
export const clearOAuthState = (c: Ctx) =>
  deleteCookie(c, OAUTH_COOKIE, { path: "/" });

/** Guards the JSON API: a signed-in creator, and same-origin for every write. */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== "GET" && !isSameOrigin(c))
    return c.text("Forbidden", 403);
  const session = await readSession(c);
  if (!session) return c.json({ error: "sign_in_required" }, 401);
  c.set("accountId", session.accountId);
  await next();
};

/** Cross-site writes are refused: SameSite=Lax keeps the cookie off them, and Origin must be ours. */
export function isSameOrigin(c: Ctx): boolean {
  const origin = c.req.header("Origin");
  return origin === new URL(c.env.PUBLIC_URL).origin;
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
