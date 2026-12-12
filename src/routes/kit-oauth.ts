/**
 * Kit OAuth: install, sign in, callback, disconnect (build plan 1.2 to 1.4).
 *
 * Confidential client (authorization code + client secret + state), because a
 * Worker can keep a secret. Kit documents PKCE for apps that cannot ("For
 * Single Page Apps (SPA) or mobile apps", enforced when "Secure application"
 * is off): https://developers.kit.com/api-reference/authentication.md
 * TODO(probe P6): does a secure app also accept code_challenge? If yes, add
 * PKCE on top as defence in depth.
 */
import type { Env } from "../env";
import { randomSecret, timingSafeEqualStr } from "../core/crypto";
import { parkAccountRows } from "../core/db";
import {
  OAUTH_COOKIE,
  OAUTH_TTL_SEC,
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  clearCookie,
  getCookie,
  json,
  readSession,
  redirect,
  sameOrigin,
  setCookie,
  signValue,
  text,
  verifyValue,
} from "../core/http";
import { log } from "../core/log";
import { now } from "../core/runtime";
import type { TokenResponse } from "../do/account";
import { page } from "../ui/page";

interface OAuthState {
  s: string; // state
  r: string | null; // Kit's `redirect`, to send the creator back at the end
  exp: number;
}

export function accountStub(env: Env, accountId: number) {
  return env.ACCOUNT_DO.get(env.ACCOUNT_DO.idFromName(String(accountId)));
}

function authorizeUrl(env: Env): string {
  return `${env.KIT_API_BASE}/v4/oauth/authorize`;
}

/** Only send creators back to Kit's own app. Anything else would be an open redirect. */
export function safeKitRedirect(value: string | null): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname === "app.kit.com" ? u.toString() : null;
  } catch {
    return null;
  }
}

async function startOAuth(env: Env, kitRedirect: string | null): Promise<Response> {
  const state = randomSecret(24);
  const cookie = await signValue(env.SESSION_SECRET, { s: state, r: kitRedirect, exp: now() + OAUTH_TTL_SEC * 1000 });
  const url = new URL(authorizeUrl(env));
  url.searchParams.set("client_id", env.KIT_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", `${env.PUBLIC_URL}/kit/callback`);
  url.searchParams.set("state", state);
  return redirect(url.toString(), { "Set-Cookie": setCookie(OAUTH_COOKIE, cookie, OAUTH_TTL_SEC) });
}

/** Kit's "Authorization URL": GET /kit/install?redirect=https://app.kit.com/apps/... */
export async function install(req: Request, env: Env): Promise<Response> {
  const kitRedirect = safeKitRedirect(new URL(req.url).searchParams.get("redirect"));
  return startOAuth(env, kitRedirect);
}

/** "Sign in with Kit" for the settings page: the same round trip. */
export async function login(_req: Request, env: Env): Promise<Response> {
  return startOAuth(env, null);
}

export async function callback(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const saved = await verifyValue<OAuthState>(env.SESSION_SECRET, getCookie(req, OAUTH_COOKIE));
  const state = url.searchParams.get("state") ?? "";
  if (!saved || !state || !timingSafeEqualStr(saved.s, state)) {
    log("warn", "oauth_state_mismatch", { route: "/kit/callback" });
    return page("Connection expired", `<p>This sign-in link expired or was opened in another browser. <a href="/login">Start again</a>.</p>`, 400);
  }
  if (url.searchParams.get("error")) {
    return page("Not connected", `<p>Kit did not grant access, so nothing was connected. <a href="/login">Try again</a>.</p>`, 400);
  }
  const code = url.searchParams.get("code");
  if (!code) return page("Not connected", "<p>Kit did not send an authorization code.</p>", 400);

  // 1. Exchange the code.
  let tokens: TokenResponse;
  try {
    const res = await fetch(`${env.KIT_API_BASE}/v4/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: env.KIT_CLIENT_ID,
        client_secret: env.KIT_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: `${env.PUBLIC_URL}/kit/callback`,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 200) {
      log("warn", "oauth_exchange_failed", { kit_status: res.status });
      return page("Not connected", "<p>Kit refused the authorization code. <a href=\"/login\">Try again</a>.</p>", 502);
    }
    tokens = (await res.json()) as TokenResponse;
    if (!tokens.access_token || !tokens.refresh_token) throw new Error("no tokens");
  } catch {
    return page("Not connected", "<p>Could not reach Kit to finish connecting. <a href=\"/login\">Try again</a>.</p>", 502);
  }

  // 2. Who installed. This is the only Kit call made outside the account's
  // Durable Object: the pair is brand new and nobody else holds it yet, and
  // we need the account id to address the object.
  let account: { id: number; name?: string; plan?: { plan_type?: string; on_trial?: boolean; trial_lapse_date?: string | null } };
  try {
    const res = await fetch(`${env.KIT_API_BASE}/v4/account`, {
      headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json()) as { account?: typeof account };
    if (res.status !== 200 || typeof body.account?.id !== "number") throw new Error(`account ${res.status}`);
    account = body.account;
  } catch {
    return page("Not connected", "<p>Kit did not return the account. <a href=\"/login\">Try again</a>.</p>", 502);
  }

  // 3. Account row, then the tokens into the account's Durable Object.
  const at = now();
  await env.DB.prepare(
    `INSERT INTO accounts (id, name, plan_type, on_trial, trial_lapse_date, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, plan_type = excluded.plan_type, on_trial = excluded.on_trial,
       trial_lapse_date = excluded.trial_lapse_date, status = 'active', status_reason = NULL, next_recheck_at = NULL, updated_at = excluded.updated_at`,
  )
    .bind(account.id, account.name ?? null, account.plan?.plan_type ?? null, account.plan?.on_trial ? 1 : 0, account.plan?.trial_lapse_date ?? null, at)
    .run();
  const stub = accountStub(env, account.id);
  await stub.storeInstallTokens(account.id, tokens);

  // 4. Kit webhooks for deleted tags, fields and sequences (best effort).
  const row = await env.DB.prepare("SELECT kit_webhook_endpoint_id FROM accounts WHERE id = ?").bind(account.id).first<{ kit_webhook_endpoint_id: number | null }>();
  if (!row?.kit_webhook_endpoint_id) await stub.registerKitWebhook(`${env.PUBLIC_URL}/hooks/kit/${account.id}`);

  log("info", "installed", { account_id: account.id });
  const session = await signValue(env.SESSION_SECRET, { a: account.id, exp: now() + SESSION_TTL_SEC * 1000 });
  return redirect(saved.r ?? "/settings?installed=1", {
    "Set-Cookie": [setCookie(SESSION_COOKIE, session, SESSION_TTL_SEC), clearCookie(OAUTH_COOKIE)],
  });
}

/** Disconnect from our side: revoke at Kit (which also marks the Kit install uninstalled), wipe tokens, park rows. */
export async function disconnect(req: Request, env: Env): Promise<Response> {
  if (!sameOrigin(req, env.PUBLIC_URL)) return text("Forbidden", 403);
  const session = await readSession(req, env.SESSION_SECRET);
  if (!session) return text("Unauthorized", 401);
  const acct = await env.DB.prepare("SELECT kit_webhook_endpoint_id FROM accounts WHERE id = ?").bind(session.a).first<{ kit_webhook_endpoint_id: number | null }>();
  await accountStub(env, session.a).disconnect(acct?.kit_webhook_endpoint_id ?? null);
  await env.DB.prepare(
    "UPDATE accounts SET status = 'uninstalled', status_reason = 'disconnected_by_creator', kit_webhook_endpoint_id = NULL, kit_webhook_secret_enc = NULL, updated_at = ? WHERE id = ?",
  )
    .bind(now(), session.a)
    .run();
  await parkAccountRows(env.DB, session.a, "uninstalled");
  log("info", "disconnected", { account_id: session.a });
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
}
