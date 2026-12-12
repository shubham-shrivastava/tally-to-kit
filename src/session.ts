/**
 * Signed cookies (Hono's HMAC-signed cookie helpers) for the creator's
 * session and the OAuth state. The value carries its own expiry.
 */
import type { Context, MiddlewareHandler } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import type { Env } from "./env";

export type AppEnv = { Bindings: Env; Variables: { accountId: number } };
export type Ctx = Context<AppEnv>;

export async function writeCookie(
  c: Ctx,
  name: string,
  value: object,
  ttlSec: number,
): Promise<void> {
  const payload = JSON.stringify({ ...value, exp: Date.now() + ttlSec * 1000 });
  await setSignedCookie(c, name, payload, c.env.SESSION_SECRET, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: ttlSec,
  });
}

export async function readCookie<T>(c: Ctx, name: string): Promise<T | null> {
  const payload = await getSignedCookie(c, c.env.SESSION_SECRET, name);
  if (!payload) return null;
  const value = JSON.parse(payload) as T & { exp: number };
  return value.exp > Date.now() ? value : null;
}

/** 12 hours, then the creator signs in with Kit again. */
export const startSession = (c: Ctx, accountId: number) =>
  writeCookie(c, "session", { accountId }, 12 * 3600);

/**
 * Guards the JSON API: a signed-in creator, and for writes an Origin header
 * from this site (SameSite=Lax already keeps the cookie off cross-site posts).
 */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const sameOrigin = c.req.header("Origin") === new URL(c.req.url).origin;
  if (c.req.method !== "GET" && !sameOrigin) return c.text("Forbidden", 403);
  const session = await readCookie<{ accountId: number }>(c, "session");
  if (!session) return c.json({ error: "sign_in_required" }, 401);
  c.set("accountId", session.accountId);
  await next();
};
