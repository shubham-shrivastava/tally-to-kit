/**
 * AccountDO: one Durable Object per Kit account, the only code that uses the
 * account's tokens. It owns:
 *  - the encrypted token pair (in its own storage, never in D1),
 *  - the single-flight refresh (Kit refresh tokens are single-use: two
 *    concurrent refreshes would revoke each other and break the install),
 *  - the request budget (500 per 60 s, under Kit's 600) and the 429 pause,
 *  - processing of the account's inbox rows in its alarm, oldest first, so
 *    two submissions for one person never interleave.
 */
import { DurableObject } from "cloudflare:workers";
import { open, randomToken, seal } from "../core/crypto";
import {
  addEvent,
  claimDue,
  finishRow,
  getAccount,
  nextDueAt,
  parkAccountRows,
  setAccountStatus,
  unparkAccountRows,
  type ClaimedRow,
} from "../core/db";
import {
  KIT_WEBHOOK_EVENTS,
  KitApi,
  KitError,
  parseErrors,
  type KitCall,
  type KitResponse,
} from "../core/kit-client";
import { log } from "../core/log";
import {
  BATCH_SIZE,
  BUCKET_LIMIT,
  BUCKET_WINDOW_MS,
  LEASE_MS,
  PLAN_RECHECK_MS,
  REFRESH_SKEW_MS,
  rateLimitDelay,
} from "../core/retry";
import { alarmWallTime, now } from "../core/runtime";
import type { Env } from "../env";
import { handleRowError, processRow } from "./process-row";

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

interface Pause {
  until: number;
  consecutive429s: number;
}

export interface KitResources {
  tags: Array<{ id: number; name: string }>;
  customFields: Array<{ id: number; key: string; label: string }>;
  sequences: Array<{ id: number; name: string; active: boolean }>;
  forms: Array<{ id: number; name: string; archived: boolean }>;
}

/** The account's Durable Object, addressed by the Kit account id. */
export function accountStub(env: Env, accountId: number) {
  return env.ACCOUNT_DO.get(env.ACCOUNT_DO.idFromName(String(accountId)));
}

const NO_PAUSE: Pause = { until: 0, consecutive429s: 0 };

export class AccountDO extends DurableObject<Env> {
  private refreshing: Promise<Tokens> | null = null;
  private tokens: Tokens | null = null;
  private budget = { windowStart: 0, used: 0 };

  // ---------------------------------------------------------------- identity

  private async accountId(): Promise<number> {
    const id = await this.ctx.storage.get<number>("account_id");
    if (id === undefined) throw new Error("account id not set");
    return id;
  }

  private async rememberAccount(accountId: number): Promise<void> {
    await this.ctx.storage.put("account_id", accountId);
  }

  // ---------------------------------------------------------------- tokens

  private async loadTokens(): Promise<Tokens | null> {
    if (this.tokens) return this.tokens;
    const sealed = await this.ctx.storage.get<string>("tokens");
    if (!sealed) return null;
    this.tokens = JSON.parse(
      await open(
        this.env.TOKEN_KEK,
        sealed,
        `account:${await this.accountId()}`,
      ),
    ) as Tokens;
    return this.tokens;
  }

  /** Durable before anyone can use the new pair. */
  private async saveTokens(tokens: Tokens): Promise<void> {
    await this.ctx.storage.put(
      "tokens",
      await seal(
        this.env.TOKEN_KEK,
        JSON.stringify(tokens),
        `account:${await this.accountId()}`,
      ),
    );
    this.tokens = tokens;
  }

  /** Called by the OAuth callback (install, re-install, sign in). The newest pair always wins. */
  async storeInstallTokens(
    accountId: number,
    raw: TokenResponse,
  ): Promise<void> {
    await this.rememberAccount(accountId);
    await this.saveTokens(tokensFrom(raw));
    await unparkAccountRows(this.env.DB, accountId, now());
    await this.scheduleAt(now());
  }

  private async accessToken(): Promise<string> {
    const tokens = await this.loadTokens();
    if (!tokens) throw new KitError("AuthRevoked", "no_tokens");
    if (tokens.expiresAt - REFRESH_SKEW_MS > now()) return tokens.accessToken;
    return (await this.refresh(tokens.accessToken)).accessToken;
  }

  /**
   * Single flight: every caller during a refresh awaits the same promise. A
   * caller holding an access token that was already replaced gets the new
   * pair without a second refresh.
   */
  private refresh(staleAccessToken: string): Promise<Tokens> {
    this.refreshing ??= this.refreshOnce(staleAccessToken).finally(
      () => (this.refreshing = null),
    );
    return this.refreshing;
  }

  private async refreshOnce(staleAccessToken: string): Promise<Tokens> {
    const current = await this.loadTokens();
    if (!current) throw new KitError("AuthRevoked", "no_tokens");
    if (
      current.accessToken !== staleAccessToken &&
      current.expiresAt - REFRESH_SKEW_MS > now()
    )
      return current;
    // Documented body: client_id, grant_type, refresh_token. client_secret is
    // added as client authentication for a confidential app.
    // TODO(probe P9): record a real refresh (expires_in, refresh token
    // lifetime) and confirm Kit accepts client_secret here.
    const res = await fetch(`${this.env.KIT_API_BASE}/v4/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: this.env.KIT_CLIENT_ID,
        client_secret: this.env.KIT_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
      }),
      signal: AbortSignal.timeout(this.timeoutMs()),
    }).catch(() => null);
    // A lost response after Kit rotated the pair surfaces as invalid_grant on
    // the next try (F8). Nothing else can be done with single-use tokens.
    if (!res || res.status >= 500 || res.status === 429)
      throw new KitError(
        "Retryable",
        "refresh_unavailable",
        res?.status ?? null,
      );
    const text = await res.text();
    // Kit: reusing a refresh token "returns an invalid_grant error" (RFC 6749).
    // Only that means the creator must sign in again; rows are parked.
    if (text.includes("invalid_grant"))
      throw new KitError("AuthRevoked", "invalid_grant", res.status);
    const body = parseJson(text) as TokenResponse | null;
    if (res.status !== 200 || !body?.access_token || !body.refresh_token) {
      // Anything else (say invalid_client after our own secret change) is our
      // problem, not the creator's: back off and retry.
      log("error", "refresh_rejected", { kit_status: res.status });
      throw new KitError(
        "Retryable",
        `refresh_status_${res.status}`,
        res.status,
      );
    }
    // A re-install or a disconnect that happened while this refresh was in
    // flight wins over the older token lineage.
    if (this.tokens?.refreshToken !== current.refreshToken) {
      if (this.tokens) return this.tokens;
      throw new KitError("AuthRevoked", "disconnected");
    }
    const tokens = tokensFrom(body);
    await this.saveTokens(tokens);
    await addEvent(this.env.DB, {
      ts: now(),
      kind: "token_refreshed",
      account_id: await this.accountId(),
    });
    return tokens;
  }

  private timeoutMs(): number {
    return Number(this.env.KIT_TIMEOUT_MS ?? 15_000);
  }

  // ---------------------------------------------------------------- rate budget and 429 pause

  private async pause(): Promise<Pause> {
    return (await this.ctx.storage.get<Pause>("pause")) ?? NO_PAUSE;
  }

  /** Throws RateLimited while paused or when this window's budget is spent. */
  private async takeBudget(): Promise<void> {
    const { until } = await this.pause();
    if (until > now()) throw new KitError("RateLimited", "paused", null, until);
    if (now() - this.budget.windowStart >= BUCKET_WINDOW_MS)
      this.budget = { windowStart: now(), used: 0 };
    if (this.budget.used >= BUCKET_LIMIT)
      throw new KitError(
        "RateLimited",
        "local_budget",
        null,
        this.budget.windowStart + BUCKET_WINDOW_MS,
      );
    this.budget.used++;
  }

  /** Kit sends no Retry-After: stop the whole account for 60 s, then 2 m, 4 m, ... up to 15 m. */
  private async pauseAfter429(): Promise<number> {
    const consecutive429s = (await this.pause()).consecutive429s + 1;
    const until = now() + rateLimitDelay(consecutive429s);
    await this.ctx.storage.put("pause", { until, consecutive429s });
    await addEvent(this.env.DB, {
      ts: now(),
      kind: "rate_limited",
      account_id: await this.accountId(),
      kit_status: 429,
    });
    return until;
  }

  /** The transport handed to KitApi. Every Kit API call for this account goes through here. */
  private kitCall: KitCall = async (method, path, body) => {
    await this.takeBudget();
    const token = await this.accessToken();
    let res = await this.send(method, path, body, token);
    if (res.status === 401) {
      // Expired or revoked access token: one single-flight refresh, one retry.
      const fresh = await this.refresh(token);
      await this.takeBudget();
      res = await this.send(method, path, body, fresh.accessToken);
      // Still 401 with a fresh token: the account lost app access (lapsed
      // trial, free plan, failed payment). Classified by behaviour, not text.
      // TODO(probe P8): record the real 401 bodies (bad token vs plan lapse).
      if (res.status === 401)
        throw new KitError(
          "AccessDenied",
          parseErrors(res.json).join("|") || "401_after_refresh",
          401,
        );
    }
    if (res.status === 429)
      throw new KitError(
        "RateLimited",
        "kit_429",
        429,
        await this.pauseAfter429(),
      );
    if (res.status === 413 || res.status >= 500)
      throw new KitError("Retryable", `status_${res.status}`, res.status);
    // A success resets the backoff, but never cuts short a pause that a
    // concurrent call started while this one was in flight.
    const pause = await this.pause();
    if (pause.consecutive429s > 0 && pause.until <= now())
      await this.ctx.storage.put("pause", NO_PAUSE);
    return res;
  };

  private async send(
    method: string,
    path: string,
    body: unknown,
    accessToken: string,
  ): Promise<KitResponse> {
    try {
      const res = await fetch(`${this.env.KIT_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
      const text = await res.text();
      return { status: res.status, text, json: parseJson(text) };
    } catch (e) {
      const timeout = e instanceof Error && e.name === "TimeoutError";
      throw new KitError("Retryable", timeout ? "timeout" : "network");
    }
  }

  private api(): KitApi {
    return new KitApi(this.kitCall);
  }

  // ---------------------------------------------------------------- scheduling

  /** Asks for processing as soon as allowed. Never cuts a 429 pause short. */
  async enqueue(accountId: number): Promise<void> {
    await this.rememberAccount(accountId);
    await this.scheduleAt(now());
  }

  private async scheduleAt(at: number): Promise<void> {
    const wall = alarmWallTime(Math.max(at, (await this.pause()).until));
    const current = await this.ctx.storage.getAlarm();
    // A current alarm in the past is the one running now: replace it.
    if (current === null || current < Date.now() || current > wall)
      await this.ctx.storage.setAlarm(wall);
  }

  override async alarm(): Promise<void> {
    try {
      await this.processDue();
    } catch (e) {
      // Never let an alarm throw: log and come back in 30 s.
      log("error", "alarm_failed", {
        reason: e instanceof Error ? e.name : "unknown",
      });
      await this.ctx.storage.setAlarm(alarmWallTime(now() + 30_000));
    }
  }

  private async processDue(): Promise<void> {
    const accountId = await this.accountId();
    if (!(await this.readyToProcess(accountId))) return;
    const rows = await claimDue(
      this.env.DB,
      accountId,
      now(),
      now() + LEASE_MS,
      randomToken(8),
      BATCH_SIZE,
    );
    for (const [i, row] of rows.entries()) {
      const stop = await this.runRow(accountId, row);
      if (stop) {
        await this.releaseRows(rows.slice(i + 1));
        if (stop === "account") return;
        break;
      }
    }
    const next = await nextDueAt(this.env.DB, accountId);
    if (next !== null) await this.scheduleAt(next);
  }

  /** False when the account cannot be served; its rows are parked. */
  private async readyToProcess(accountId: number): Promise<boolean> {
    const account = await getAccount(this.env.DB, accountId);
    if (!account) return false;
    if (account.status !== "active") {
      await parkAccountRows(this.env.DB, accountId, account.status);
      return false;
    }
    if (await this.loadTokens()) return true;
    await setAccountStatus(
      this.env.DB,
      accountId,
      "needs_reauth",
      "no_tokens",
      now(),
    );
    await parkAccountRows(this.env.DB, accountId, "needs_reauth");
    return false;
  }

  private async runRow(
    accountId: number,
    row: ClaimedRow,
  ): Promise<"batch" | "account" | null> {
    try {
      await processRow(this.env, this.api(), accountId, row);
      return null;
    } catch (e) {
      // Anything unexpected (a decrypt or D1 error, a bad stored mapping) is a
      // counted attempt with the normal backoff and 72 h give-up, so one bad
      // row can never block its batch.
      const error =
        e instanceof KitError
          ? e
          : new KitError(
              "Retryable",
              `unexpected:${e instanceof Error ? e.name : "unknown"}`,
            );
      return handleRowError(this.env.DB, accountId, row, error);
    }
  }

  /** Hands the unprocessed rows of a stopped batch back, without counting an attempt. */
  private async releaseRows(rows: ClaimedRow[]): Promise<void> {
    const at = Math.max(now(), (await this.pause()).until);
    for (const row of rows)
      await finishRow(this.env.DB, row, {
        status: "pending",
        at: now(),
        next_attempt_at: at,
      });
  }

  // ---------------------------------------------------------------- settings page, install, uninstall

  async listResources(): Promise<KitResources> {
    const api = this.api();
    const tags = await api.listAll("/v4/tags", "tags");
    const fields = await api.listAll("/v4/custom_fields", "custom_fields");
    const sequences = await api.listAll("/v4/sequences", "sequences");
    const forms = await api.listAll("/v4/forms", "forms");
    return {
      tags: tags.map((t) => ({ id: Number(t.id), name: String(t.name) })),
      customFields: fields.map((f) => ({
        id: Number(f.id),
        key: String(f.key),
        label: String(f.label),
      })),
      sequences: sequences.map((s) => ({
        id: Number(s.id),
        name: String(s.name),
        active: s.active === true,
      })),
      forms: forms.map((f) => ({
        id: Number(f.id),
        name: String(f.name),
        archived: f.archived === true,
      })),
    };
  }

  /**
   * Registers a Kit webhook endpoint so a deleted tag, field or sequence shows
   * on the settings page before a submission fails. Best effort: Kit answers
   * 404 when webhooks are not enabled for the account.
   */
  async registerKitWebhook(url: string): Promise<boolean> {
    const accountId = await this.accountId();
    const res = await this.api()
      .createWebhookEndpoint(url, KIT_WEBHOOK_EVENTS)
      .catch(() => null);
    const endpoint = (
      res?.json as { webhook_endpoint?: { id: number; secret: string } } | null
    )?.webhook_endpoint;
    if (res?.status !== 201 || !endpoint) {
      log("warn", "kit_webhook_not_registered", {
        account_id: accountId,
        kit_status: res?.status ?? null,
      });
      return false;
    }
    await this.env.DB.prepare(
      "UPDATE accounts SET kit_webhook_endpoint_id = ?, kit_webhook_secret_enc = ?, updated_at = ? WHERE id = ?",
    )
      .bind(
        endpoint.id,
        await seal(
          this.env.TOKEN_KEK,
          endpoint.secret,
          `kitwebhook:${accountId}`,
        ),
        now(),
        accountId,
      )
      .run();
    return true;
  }

  /** Disconnect from our side: delete our Kit webhook, revoke both tokens, wipe them. */
  async disconnect(webhookEndpointId: number | null): Promise<void> {
    const tokens = await this.loadTokens();
    if (tokens && webhookEndpointId)
      await this.api()
        .deleteWebhookEndpoint(webhookEndpointId)
        .catch(() => null);
    if (tokens) {
      await this.revoke(tokens.refreshToken, "refresh_token");
      await this.revoke(tokens.accessToken, "access_token");
    }
    await this.ctx.storage.delete("tokens");
    this.tokens = null;
    await this.ctx.storage.deleteAlarm();
  }

  /** RFC 7009 revoke; Kit answers 200 even for unknown tokens. */
  private async revoke(token: string, hint: string): Promise<void> {
    const form = new URLSearchParams({
      token,
      client_id: this.env.KIT_CLIENT_ID,
      client_secret: this.env.KIT_CLIENT_SECRET,
      token_type_hint: hint,
    });
    await fetch(`${this.env.KIT_API_BASE}/v4/oauth/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(this.timeoutMs()),
    }).catch(() => log("warn", "revoke_failed", {}));
  }

  /** Re-checks a plan-lapsed account (cron, every 6 h). */
  async recheckPlan(): Promise<void> {
    const accountId = await this.accountId();
    try {
      const res = await this.api().getAccount();
      if (res.status !== 200)
        throw new KitError("AccessDenied", `status_${res.status}`);
      await setAccountStatus(this.env.DB, accountId, "active", null, now());
      await unparkAccountRows(this.env.DB, accountId, now());
      await this.scheduleAt(now());
    } catch (e) {
      const revoked = e instanceof KitError && e.cls === "AuthRevoked";
      if (revoked)
        await setAccountStatus(
          this.env.DB,
          accountId,
          "needs_reauth",
          e.detail,
          now(),
        );
      else
        await setAccountStatus(
          this.env.DB,
          accountId,
          "plan_lapsed",
          "still_lapsed",
          now(),
          now() + PLAN_RECHECK_MS,
        );
    }
  }

  /** Staging test hook (F7 live drill): make the stored access token look expired. */
  async expireAccessToken(): Promise<boolean> {
    const tokens = await this.loadTokens();
    if (tokens) await this.saveTokens({ ...tokens, expiresAt: now() - 1 });
    return tokens !== null;
  }
}

/** Lifetimes come from every response, never hard-coded (Kit's examples show 172800 s and 7200 s). */
function tokensFrom(raw: TokenResponse): Tokens {
  return {
    accessToken: raw.access_token,
    refreshToken: raw.refresh_token,
    expiresAt: now() + raw.expires_in * 1000,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
