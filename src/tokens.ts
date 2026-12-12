/**
 * KitTokens: one Durable Object per Kit account, holding that account's
 * OAuth tokens (encrypted).
 *
 * Kit refresh tokens are single-use: if two refreshes ran at once, the second
 * would use a token the first just spent, and Kit would revoke the install.
 * A Durable Object runs one copy per account, and blockConcurrencyWhile()
 * holds every other caller until a refresh is finished, so a refresh never
 * runs twice at once.
 */
import { DurableObject } from "cloudflare:workers";
import { open, seal } from "./crypto";
import type { Env } from "./env";

export const KIT_API = "https://api.kit.com";
/** Refresh this long before the access token expires. */
const EARLY_MS = 5 * 60_000;

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export function tokensFor(env: Env, accountId: number) {
  return env.KIT_TOKENS.get(env.KIT_TOKENS.idFromName(String(accountId)));
}

export class KitTokens extends DurableObject<Env> {
  /** Stores a new pair from the OAuth callback. The newest pair always wins. */
  async save(raw: TokenResponse): Promise<void> {
    const tokens: Tokens = {
      accessToken: raw.access_token,
      refreshToken: raw.refresh_token,
      expiresAt: Date.now() + raw.expires_in * 1000,
    };
    const sealed = await seal(
      this.env.TOKEN_KEK,
      JSON.stringify(tokens),
      this.ctx.id.toString(),
    );
    await this.ctx.storage.put("tokens", sealed);
  }

  /**
   * A usable access token, or null if there is none (never installed, or Kit
   * refused the refresh and the creator must sign in again). Pass the token
   * Kit just answered 401 to, and it is refreshed even if not expired yet.
   * Throws if Kit could not be reached; the caller retries later.
   */
  async accessToken(rejected?: string): Promise<string | null> {
    const tokens = await this.load();
    if (!tokens || isUsable(tokens, rejected))
      return tokens?.accessToken ?? null;
    const result = await this.ctx.blockConcurrencyWhile(() =>
      this.refresh(rejected),
    );
    if (result === "unavailable") throw new Error("token refresh unavailable");
    return result;
  }

  private async load(): Promise<Tokens | null> {
    const sealed = await this.ctx.storage.get<string>("tokens");
    if (!sealed) return null;
    const json = await open(this.env.TOKEN_KEK, sealed, this.ctx.id.toString());
    return JSON.parse(json) as Tokens;
  }

  /** Never throws: a throw inside blockConcurrencyWhile() would reset the object. */
  private async refresh(
    rejected?: string,
  ): Promise<string | null | "unavailable"> {
    const tokens = await this.load().catch(() => null);
    if (!tokens) return null;
    // Another caller may have refreshed while this one waited.
    if (isUsable(tokens, rejected)) return tokens.accessToken;
    const res = await fetch(`${KIT_API}/v4/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: this.env.KIT_CLIENT_ID,
        client_secret: this.env.KIT_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as
      (TokenResponse & { error?: string }) | null;
    if (res?.ok && body?.access_token && body.refresh_token) {
      await this.save(body);
      return body.access_token;
    }
    // Kit: reusing a refresh token "returns an invalid_grant error". Only
    // that means the creator must sign in again.
    if (body?.error === "invalid_grant") {
      await this.ctx.storage.delete("tokens");
      return null;
    }
    return "unavailable"; // network, 5xx, 429, or our own misconfiguration
  }
}

function isUsable(tokens: Tokens, rejected?: string): boolean {
  return (
    tokens.accessToken !== rejected && tokens.expiresAt - EARLY_MS > Date.now()
  );
}
