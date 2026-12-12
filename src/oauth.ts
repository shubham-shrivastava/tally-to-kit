/**
 * Kit OAuth (authorization code with a client secret):
 * https://developers.kit.com/api-reference/authentication.md
 *
 * /kit/install is the app's "Authorization URL" in Kit, /login is "Sign in
 * with Kit" on the settings page. Both send the creator to Kit, and Kit sends
 * them back to /kit/callback with a code.
 */
import { requeue } from "./deliver";
import { randomHex } from "./crypto";
import { deleteCookie } from "hono/cookie";
import { readCookie, startSession, writeCookie, type Ctx } from "./session";
import { KIT_API } from "./env";
import { tokensFor, type TokenResponse } from "./tokens";

interface OAuthState {
  state: string;
  /** Where Kit asked us to send the creator at the end. */
  kitRedirect: string | null;
}

/** Only Kit's own app is an allowed place to return to; anything else would be an open redirect. */
export function safeKitRedirect(value: string | undefined): string | null {
  const url = URL.parse(value ?? "");
  return url?.protocol === "https:" && url.hostname === "app.kit.com"
    ? url.toString()
    : null;
}

const redirectUri = (c: Ctx) => `${new URL(c.req.url).origin}/kit/callback`;

async function startOAuth(c: Ctx, kitRedirect: string | null) {
  const state = randomHex(24);
  await writeCookie(c, "oauth", { state, kitRedirect }, 10 * 60);
  const params = new URLSearchParams({
    client_id: c.env.KIT_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri(c),
    state,
  });
  return c.redirect(`${KIT_API}/v4/oauth/authorize?${params}`);
}

export const install = (c: Ctx) =>
  startOAuth(c, safeKitRedirect(c.req.query("redirect")));

export const login = (c: Ctx) => startOAuth(c, null);

export async function callback(c: Ctx): Promise<Response> {
  const saved = await readCookie<OAuthState>(c, "oauth");
  if (!saved || saved.state !== c.req.query("state"))
    return c.text("This sign-in link expired. Start again at /login.", 400);
  const code = c.req.query("code");
  const tokens = code ? await exchangeCode(c, code) : null;
  const account = tokens ? await fetchAccount(tokens.access_token) : null;
  if (!tokens || !account)
    return c.text("Kit did not connect. Try again at /login.", 400);

  await c.env.DB.prepare(
    `INSERT INTO accounts (id, name, status, created_at) VALUES (?1, ?2, 'active', ?3)
     ON CONFLICT (id) DO UPDATE SET name = ?2, status = 'active'`,
  )
    .bind(account.id, account.name ?? null, Date.now())
    .run();
  await tokensFor(c.env, account.id).save(tokens);
  // Submissions that waited for this sign-in go again.
  await requeue(
    c.env,
    "account_id = ? AND status = 'parked' AND reason IN ('needs_reauth', 'no_access')",
    account.id,
  );
  deleteCookie(c, "oauth", { path: "/" });
  await startSession(c, account.id);
  return c.redirect(saved.kitRedirect ?? "/");
}

async function exchangeCode(
  c: Ctx,
  code: string,
): Promise<TokenResponse | null> {
  const res = await fetch(`${KIT_API}/v4/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: c.env.KIT_CLIENT_ID,
      client_secret: c.env.KIT_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(c),
    }),
  });
  return res.ok ? res.json<TokenResponse>() : null;
}

/** Who installed. The token pair is brand new, so nobody else is using it yet. */
async function fetchAccount(
  accessToken: string,
): Promise<{ id: number; name?: string } | null> {
  const res = await fetch(`${KIT_API}/v4/account`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const body = await res.json<{ account?: { id: number; name?: string } }>();
  return body.account ?? null;
}
