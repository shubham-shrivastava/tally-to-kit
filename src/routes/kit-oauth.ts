/**
 * Kit OAuth: install, sign in, callback, disconnect.
 *
 * Confidential client (authorization code + client secret + state), because a
 * Worker can keep a secret. Kit documents PKCE for apps that cannot ("Single
 * Page Apps (SPA) or mobile apps", enforced when "Secure application" is off):
 * https://developers.kit.com/api-reference/authentication.md
 * TODO(probe P6): does a secure app also accept code_challenge? If yes, add
 * PKCE on top as defence in depth.
 */
import { randomToken, safeEqual } from "../core/crypto";
import { parkAccountRows } from "../core/db";
import { log } from "../core/log";
import { now } from "../core/runtime";
import {
  clearOAuthState,
  endSession,
  isSameOrigin,
  readOAuthState,
  readSession,
  saveOAuthState,
  startSession,
  type Ctx,
} from "../core/session";
import type { TokenResponse } from "../do/account";
import type { Env } from "../env";
import { page } from "../ui/page";

interface KitAccount {
  id: number;
  name?: string;
  plan?: {
    plan_type?: string;
    on_trial?: boolean;
    trial_lapse_date?: string | null;
  };
}

export function accountStub(env: Env, accountId: number) {
  return env.ACCOUNT_DO.get(env.ACCOUNT_DO.idFromName(String(accountId)));
}

/** Only send creators back to Kit's own app; anything else would be an open redirect. */
export function safeKitRedirect(value: string | undefined): string | null {
  if (!URL.canParse(value ?? "")) return null;
  const url = new URL(value!);
  return url.protocol === "https:" && url.hostname === "app.kit.com"
    ? url.toString()
    : null;
}

const redirectUri = (env: Env) => `${env.PUBLIC_URL}/kit/callback`;

async function startOAuth(
  c: Ctx,
  kitRedirect: string | null,
): Promise<Response> {
  const state = randomToken(24);
  await saveOAuthState(c, { state, kitRedirect });
  const url = new URL(`${c.env.KIT_API_BASE}/v4/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: c.env.KIT_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri(c.env),
    state,
  }).toString();
  return c.redirect(url.toString(), 302);
}

/** Kit's "Authorization URL": GET /kit/install?redirect=https://app.kit.com/apps/... */
export const install = (c: Ctx) =>
  startOAuth(c, safeKitRedirect(c.req.query("redirect")));

/** "Sign in with Kit" for the settings page: the same round trip. */
export const login = (c: Ctx) => startOAuth(c, null);

export async function callback(c: Ctx): Promise<Response> {
  const saved = await readOAuthState(c);
  const state = c.req.query("state") ?? "";
  if (!saved || !safeEqual(saved.state, state)) {
    return page(
      "Connection expired",
      `<p>This sign-in link expired or was opened in another browser. <a href="/login">Start again</a>.</p>`,
      400,
    );
  }
  const code = c.req.query("code");
  if (c.req.query("error") || !code) {
    return page(
      "Not connected",
      `<p>Kit did not grant access, so nothing was connected. <a href="/login">Try again</a>.</p>`,
      400,
    );
  }
  const tokens = await exchangeCode(c.env, code);
  const account = tokens && (await fetchAccount(c.env, tokens.access_token));
  if (!tokens || !account) {
    return page(
      "Not connected",
      `<p>Could not finish connecting to Kit. <a href="/login">Try again</a>.</p>`,
      502,
    );
  }

  await saveAccount(c.env, account);
  const stub = accountStub(c.env, account.id);
  await stub.storeInstallTokens(account.id, tokens);
  const registered = await c.env.DB.prepare(
    "SELECT kit_webhook_endpoint_id FROM accounts WHERE id = ?",
  )
    .bind(account.id)
    .first<number>("kit_webhook_endpoint_id");
  if (!registered)
    await stub.registerKitWebhook(
      `${c.env.PUBLIC_URL}/hooks/kit/${account.id}`,
    );

  log("info", "installed", { account_id: account.id });
  clearOAuthState(c);
  await startSession(c, account.id);
  return c.redirect(saved.kitRedirect ?? "/settings?installed=1", 302);
}

async function exchangeCode(
  env: Env,
  code: string,
): Promise<TokenResponse | null> {
  const res = await fetch(`${env.KIT_API_BASE}/v4/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: env.KIT_CLIENT_ID,
      client_secret: env.KIT_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(env),
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (res?.status !== 200) {
    log("warn", "oauth_exchange_failed", { kit_status: res?.status ?? null });
    return null;
  }
  const body = (await res.json()) as TokenResponse;
  return body.access_token && body.refresh_token ? body : null;
}

/**
 * Who installed. The only Kit API call made outside the account's Durable
 * Object: the token pair is brand new, nobody else holds it, and we need the
 * account id to address the object.
 */
async function fetchAccount(
  env: Env,
  accessToken: string,
): Promise<KitAccount | null> {
  const res = await fetch(`${env.KIT_API_BASE}/v4/account`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (res?.status !== 200) return null;
  const body = (await res.json()) as { account?: KitAccount };
  return typeof body.account?.id === "number" ? body.account : null;
}

async function saveAccount(env: Env, account: KitAccount): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO accounts (id, name, plan_type, on_trial, trial_lapse_date, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, plan_type = excluded.plan_type, on_trial = excluded.on_trial,
       trial_lapse_date = excluded.trial_lapse_date, status = 'active', status_reason = NULL, next_recheck_at = NULL, updated_at = excluded.updated_at`,
  )
    .bind(
      account.id,
      account.name ?? null,
      account.plan?.plan_type ?? null,
      account.plan?.on_trial ? 1 : 0,
      account.plan?.trial_lapse_date ?? null,
      now(),
    )
    .run();
}

/** Disconnect from our side: revoke at Kit (which also marks the Kit install uninstalled), wipe tokens, park rows. */
export async function disconnect(c: Ctx): Promise<Response> {
  const session = await readSession(c);
  if (!isSameOrigin(c) || !session) return c.text("Forbidden", 403);
  const endpointId = await c.env.DB.prepare(
    "SELECT kit_webhook_endpoint_id FROM accounts WHERE id = ?",
  )
    .bind(session.accountId)
    .first<number | null>("kit_webhook_endpoint_id");
  await accountStub(c.env, session.accountId).disconnect(endpointId);
  await c.env.DB.prepare(
    "UPDATE accounts SET status = 'uninstalled', status_reason = 'disconnected_by_creator', kit_webhook_endpoint_id = NULL, kit_webhook_secret_enc = NULL, updated_at = ? WHERE id = ?",
  )
    .bind(now(), session.accountId)
    .run();
  await parkAccountRows(c.env.DB, session.accountId, "uninstalled");
  log("info", "disconnected", { account_id: session.accountId });
  endSession(c);
  return c.json({ ok: true });
}
