/**
 * AccountDO: one Durable Object per Kit account (build plan 3.6).
 *
 * It is the only thing that ever uses an account's tokens. It owns:
 *  - the encrypted token pair (in its own storage, never in D1),
 *  - the single-flight refresh (Kit refresh tokens are single-use: two
 *    concurrent refreshes would revoke each other and break the install),
 *  - the request budget (500 per 60 s, under Kit's 600) and the 429 pause
 *    (60 s, then 2 m, 4 m, ... capped at 15 m; Kit sends no Retry-After),
 *  - processing of the account's inbox rows in its alarm, oldest first, so two
 *    submissions for one person never interleave.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { keyringFromEnv, open, randomId, seal, emailHash, type Keyring } from "../core/crypto";
import {
  addEvent,
  advanceApplied,
  claimDue,
  finishRow,
  getAccount,
  getApplied,
  getConnection,
  getMapping,
  nextDueAt,
  parkAccountRows,
  setAccountStatus,
  unparkAccountRows,
  type ClaimedRow,
} from "../core/db";
import { KIT_WEBHOOK_EVENTS, KitApi, KitError, parseErrors, type KitCall, type KitResponse } from "../core/kit-client";
import { log } from "../core/log";
import { buildPlan, type Mapping } from "../core/mapping";
import { executePlan } from "../core/processor";
import {
  BATCH_SIZE,
  BUCKET_LIMIT,
  BUCKET_WINDOW_MS,
  LEASE_MS,
  PLAN_RECHECK_MS,
  REFRESH_SKEW_MS,
  nextRetry,
  rateLimitDelay,
} from "../core/retry";
import { alarmWallTime, now } from "../core/runtime";
import { parseTally } from "../sources/tally/parse";

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type?: string;
  scope?: string;
  created_at?: number;
}

interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface PauseState {
  pausedUntil: number;
  consecutive429s: number;
}

export interface KitResources {
  tags: Array<{ id: number; name: string }>;
  customFields: Array<{ id: number; key: string; label: string }>;
  sequences: Array<{ id: number; name: string; active: boolean | null }>;
  forms: Array<{ id: number; name: string; archived: boolean | null }>;
}

const TOKENS_KEY = "tokens";
const ACCOUNT_KEY = "account_id";
const PAUSE_KEY = "pause";
const BUCKET_KEY = "bucket";

export class AccountDO extends DurableObject<Env> {
  private refreshing: Promise<Tokens> | null = null;
  private tokenCache: Tokens | null = null;
  private pause: PauseState | null = null;
  private bucket: { start: number; count: number } | null = null;
  private ringCache: Keyring | null = null;

  private ring(): Keyring {
    this.ringCache ??= keyringFromEnv(this.env);
    return this.ringCache;
  }

  // -------------------------------------------------------------------------
  // Identity
  // -------------------------------------------------------------------------

  private async accountId(): Promise<number> {
    const id = await this.ctx.storage.get<number>(ACCOUNT_KEY);
    if (typeof id === "number") return id;
    // Every stub is addressed by idFromName(String(accountId)).
    const fromName = Number(this.ctx.id.name);
    if (!Number.isInteger(fromName)) throw new Error("account id unknown");
    await this.ctx.storage.put(ACCOUNT_KEY, fromName);
    return fromName;
  }

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------

  private async loadTokens(): Promise<Tokens | null> {
    if (this.tokenCache) return this.tokenCache;
    const envelope = await this.ctx.storage.get<string>(TOKENS_KEY);
    if (!envelope) return null;
    const accountId = await this.accountId();
    const plain = await open(this.ring(), envelope, `account:${accountId}`);
    const t = JSON.parse(plain) as Tokens;
    this.tokenCache = t;
    // Lazy re-encrypt after a key rotation.
    if (!envelope.startsWith(`v${this.ring().current}.`)) await this.saveTokens(t);
    return t;
  }

  /** Writes the pair durably before anyone can use it. */
  private async saveTokens(t: Tokens): Promise<void> {
    const accountId = await this.accountId();
    const envelope = await seal(this.ring(), JSON.stringify(t), `account:${accountId}`);
    await this.ctx.storage.put(TOKENS_KEY, envelope);
    this.tokenCache = t;
  }

  /** Called by the OAuth callback (install, re-install, sign in). The newest pair always wins. */
  async storeInstallTokens(accountId: number, raw: TokenResponse): Promise<void> {
    await this.ctx.storage.put(ACCOUNT_KEY, accountId);
    await this.saveTokens(tokensFrom(raw));
    this.pause = null;
    await this.ctx.storage.delete(PAUSE_KEY);
    const at = now();
    const n = await unparkAccountRows(this.env.DB, accountId, at);
    if (n) log("info", "rows_unparked", { account_id: accountId, count: n, reason: "reauthorised" });
    await this.scheduleAt(at);
  }

  async hasTokens(): Promise<boolean> {
    return (await this.loadTokens()) !== null;
  }

  private async getAccessToken(): Promise<string> {
    const t = await this.loadTokens();
    if (!t) throw new KitError("AuthRevoked", "no_tokens");
    if (t.expiresAt - REFRESH_SKEW_MS <= now()) return (await this.refreshTokens(t.accessToken)).accessToken;
    return t.accessToken;
  }

  /**
   * Single flight: every caller during a refresh awaits the same promise. A
   * caller holding an access token that was already replaced gets the new pair
   * without a second refresh.
   */
  private refreshTokens(staleAccessToken: string): Promise<Tokens> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh(staleAccessToken).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(staleAccessToken: string): Promise<Tokens> {
    const cur = await this.loadTokens();
    if (!cur) throw new KitError("AuthRevoked", "no_tokens");
    if (cur.accessToken !== staleAccessToken && cur.expiresAt - REFRESH_SKEW_MS > now()) return cur;
    const accountId = await this.accountId();
    let res: Response;
    try {
      res = await fetch(`${this.env.KIT_API_BASE}/v4/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        // Documented body: client_id, grant_type, refresh_token. client_secret
        // is added as RFC 6749 client authentication for a confidential app.
        // TODO(probe P9): record a real refresh (expires_in, refresh lifetime)
        // and confirm Kit accepts client_secret here.
        body: JSON.stringify({
          client_id: this.env.KIT_CLIENT_ID,
          client_secret: this.env.KIT_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: cur.refreshToken,
        }),
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
    } catch {
      // If Kit rotated the pair but the response was lost, the old refresh
      // token is now revoked and the next attempt gets invalid_grant (F8).
      log("warn", "refresh_failed", { account_id: accountId, error_class: "Retryable", reason: "network" });
      throw new KitError("Retryable", "refresh_network");
    }
    const text = await res.text();
    if (res.status === 200) {
      const json = safeJson(text) as TokenResponse | null;
      if (!json?.access_token || !json.refresh_token) throw new KitError("Retryable", "refresh_bad_body", 200);
      const t = tokensFrom(json);
      await this.saveTokens(t);
      log("info", "token_refreshed", { account_id: accountId });
      await addEvent(this.env.DB, { ts: now(), kind: "token_refreshed", account_id: accountId });
      return t;
    }
    if (res.status >= 500 || res.status === 429) throw new KitError("Retryable", `refresh_status_${res.status}`, res.status);
    // 400/401 with invalid_grant (reused or revoked refresh token) or any
    // other client error: the install can no longer be used. Park, never fail.
    log("warn", "refresh_rejected", { account_id: accountId, kit_status: res.status, reason: text.includes("invalid_grant") ? "invalid_grant" : "other" });
    throw new KitError("AuthRevoked", text.includes("invalid_grant") ? "invalid_grant" : `refresh_status_${res.status}`, res.status);
  }

  private timeoutMs(): number {
    const v = Number(this.env.KIT_TIMEOUT_MS ?? "15000");
    return Number.isFinite(v) && v > 0 ? v : 15000;
  }

  // -------------------------------------------------------------------------
  // Rate budget and 429 pause
  // -------------------------------------------------------------------------

  private async loadPause(): Promise<PauseState> {
    this.pause ??= (await this.ctx.storage.get<PauseState>(PAUSE_KEY)) ?? { pausedUntil: 0, consecutive429s: 0 };
    return this.pause;
  }

  private async takeBudget(): Promise<void> {
    if (!this.bucket) this.bucket = (await this.ctx.storage.get<{ start: number; count: number }>(BUCKET_KEY)) ?? { start: now(), count: 0 };
    const t = now();
    if (t - this.bucket.start >= BUCKET_WINDOW_MS) this.bucket = { start: t, count: 0 };
    if (this.bucket.count >= BUCKET_LIMIT) {
      throw new KitError("RateLimited", "local_budget", null, this.bucket.start + BUCKET_WINDOW_MS);
    }
    this.bucket.count++;
    // Persist the window start so a restart does not reset the budget early.
    if (this.bucket.count === 1 || this.bucket.count % 50 === 0) await this.ctx.storage.put(BUCKET_KEY, this.bucket);
  }

  /** The transport handed to KitApi. All Kit API calls for this account go through here. */
  private kitCall: KitCall = async (method, path, body) => {
    const pause = await this.loadPause();
    if (pause.pausedUntil > now()) throw new KitError("RateLimited", "paused", null, pause.pausedUntil);
    await this.takeBudget();
    const access = await this.getAccessToken();
    let res = await this.send(method, path, body, access);
    if (res.status === 401) {
      // Expired or revoked access token: one single-flight refresh, one retry.
      const fresh = await this.refreshTokens(access);
      await this.takeBudget();
      res = await this.send(method, path, body, fresh.accessToken);
      if (res.status === 401) {
        // A fresh token and still 401: per Kit's docs this is an account that
        // lost app access (lapsed trial, free plan, failed payment).
        // TODO(probe P8): record the real 401 bodies (bad token vs plan lapse)
        // as fixtures. We classify by behaviour, not by the message text.
        throw new KitError("AccessDenied", parseErrors(res.json).join("|").slice(0, 120) || "401_after_refresh", 401);
      }
    }
    if (res.status === 429) {
      const p = await this.loadPause();
      p.consecutive429s += 1;
      p.pausedUntil = now() + rateLimitDelay(p.consecutive429s);
      await this.ctx.storage.put(PAUSE_KEY, p);
      const accountId = await this.accountId();
      log("warn", "rate_limited", { account_id: accountId, count: p.consecutive429s, duration_ms: p.pausedUntil - now() });
      await addEvent(this.env.DB, { ts: now(), kind: "rate_limited", account_id: accountId, kit_status: 429 });
      throw new KitError("RateLimited", "kit_429", 429, p.pausedUntil);
    }
    if (res.status === 413 || res.status >= 500) throw new KitError("Retryable", `status_${res.status}`, res.status);
    if (res.status >= 200 && res.status < 300 && (await this.loadPause()).consecutive429s > 0) {
      this.pause = { pausedUntil: 0, consecutive429s: 0 };
      await this.ctx.storage.put(PAUSE_KEY, this.pause);
    }
    return res;
  };

  private async send(method: string, path: string, body: unknown, accessToken: string): Promise<KitResponse> {
    let res: Response;
    try {
      res = await fetch(`${this.env.KIT_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new KitError("Retryable", timeout ? "timeout" : "network");
    }
    const text = await res.text();
    return { status: res.status, text, json: safeJson(text) };
  }

  private api(): KitApi {
    return new KitApi(this.kitCall);
  }

  // -------------------------------------------------------------------------
  // Scheduling
  // -------------------------------------------------------------------------

  /** Asks for processing as soon as allowed. Never cuts a 429 pause short. */
  async enqueue(accountId?: number): Promise<void> {
    if (typeof accountId === "number" && (await this.ctx.storage.get<number>(ACCOUNT_KEY)) === undefined) {
      await this.ctx.storage.put(ACCOUNT_KEY, accountId);
    }
    await this.scheduleAt(now());
  }

  private async scheduleAt(at: number): Promise<void> {
    const pause = await this.loadPause();
    const target = Math.max(at, pause.pausedUntil);
    let current = await this.ctx.storage.getAlarm();
    // An alarm time in the past is the one running right now: replace it.
    if (current !== null && current < Date.now()) current = null;
    const wall = alarmWallTime(target);
    if (current === null || current > wall) await this.ctx.storage.setAlarm(wall);
  }

  override async alarm(): Promise<void> {
    try {
      await this.processDue();
    } catch (e) {
      // Never let an alarm throw: classify, log and come back later.
      log("error", "alarm_failed", { error_class: e instanceof KitError ? e.cls : "unexpected", reason: e instanceof Error ? e.name : "unknown" });
      await this.ctx.storage.setAlarm(alarmWallTime(now() + 30_000));
    }
  }

  private async processDue(): Promise<void> {
    const accountId = await this.accountId();
    const db = this.env.DB;
    const pause = await this.loadPause();
    if (pause.pausedUntil > now()) {
      await this.scheduleAt(pause.pausedUntil);
      return;
    }
    const account = await getAccount(db, accountId);
    if (!account) return;
    if (account.status !== "active") {
      await parkAccountRows(db, accountId, account.status);
      return;
    }
    if (!(await this.hasTokens())) {
      await setAccountStatus(db, accountId, "needs_reauth", "no_tokens", now());
      await parkAccountRows(db, accountId, "needs_reauth");
      return;
    }

    const leaseId = randomId(8);
    const rows = await claimDue(db, accountId, now(), now() + LEASE_MS, leaseId, BATCH_SIZE);
    for (let i = 0; i < rows.length; i++) {
      const stop = await this.processRow(accountId, rows[i]!);
      if (stop) {
        // Hand the rest of the batch back untouched (no attempt counted).
        const p = await this.loadPause();
        for (const rest of rows.slice(i + 1)) {
          await finishRow(db, rest, { status: "pending", at: now(), next_attempt_at: Math.max(now(), p.pausedUntil) });
        }
        if (stop === "account") return;
        break;
      }
    }
    const next = await nextDueAt(db, accountId);
    if (next !== null) await this.scheduleAt(next);
  }

  /** Returns "batch" to stop this run (429), "account" if the account can no longer be served, or null. */
  private async processRow(accountId: number, row: ClaimedRow): Promise<"batch" | "account" | null> {
    const db = this.env.DB;
    const started = now();
    const ids = { account_id: accountId, connection_id: row.connection_id, submission_id: row.submission_id };
    const attempt = row.attempts + 1;

    const connection = await getConnection(db, row.connection_id);
    if (!connection || connection.status === "deleted") {
      await finishRow(db, row, { status: "failed", at: now(), park_reason: "connection_deleted", last_error_class: "Permanent" });
      return null;
    }
    const mappingRow = await getMapping(db, row.connection_id);
    if (!mappingRow) {
      await finishRow(db, row, { status: "parked", at: now(), park_reason: "no_mapping" });
      await addEvent(db, { ts: now(), kind: "parked", ...ids, detail: "no_mapping" });
      return null;
    }
    if (!row.payload_enc) {
      await finishRow(db, row, { status: "failed", at: now(), park_reason: "payload_purged", last_error_class: "Permanent" });
      return null;
    }

    const raw = await open(this.ring(), row.payload_enc, `${row.connection_id}:${row.submission_id}`);
    const parsed = parseTally(new TextEncoder().encode(raw));
    if (!parsed.ok) {
      await finishRow(db, row, { status: "failed", at: now(), park_reason: `unparseable:${parsed.reason}`, last_error_class: "Permanent" });
      return null;
    }
    const mapping = JSON.parse(mappingRow.json) as Mapping;
    const plan = buildPlan(parsed.submission, mapping);

    if (plan.kind === "reject") {
      await finishRow(db, row, { status: "failed", at: now(), park_reason: plan.reason, last_error_class: "Permanent", mapping_version: mappingRow.version });
      await addEvent(db, { ts: now(), kind: "failed", ...ids, detail: plan.reason });
      log("warn", "row_failed", { ...ids, error_class: "Permanent", reason: plan.reason });
      return null;
    }
    if (plan.kind === "skip") {
      await finishRow(db, row, { status: "done", at: now(), outcome: `skipped_${plan.reason}`, mapping_version: mappingRow.version });
      await addEvent(db, { ts: now(), kind: "done", ...ids, duration_ms: now() - row.received_at, detail: `skipped_${plan.reason}` });
      return null;
    }

    const eh = await emailHash(this.env.EMAIL_PEPPER, plan.email);
    const applied = await getApplied(db, accountId, eh);
    const stale = applied !== null && applied.last_occurred_at > row.occurred_at && applied.kit_subscriber_id !== null;

    try {
      const result = await executePlan(this.api(), plan, {
        staleSubscriberId: stale ? applied!.kit_subscriber_id : null,
        referrer: parsed.submission.formId ? `https://tally.so/r/${parsed.submission.formId}` : this.env.PUBLIC_URL,
      });
      if (!stale) await advanceApplied(db, accountId, eh, row.occurred_at, result.subscriberId);
      let outcome = "applied";
      if (result.fieldsSkippedAsStale) outcome = "applied_stale_fields_skipped";
      // D15 (open): Kit's upsert cannot re-activate someone who unsubscribed.
      // Plan default: record it, show it, do not count it as a failure.
      if (result.subscriberState === "cancelled") outcome = "subscriber_cancelled";
      await finishRow(db, row, {
        status: "done",
        at: now(),
        outcome,
        kit_subscriber_id: result.subscriberId,
        mapping_version: mappingRow.version,
        email_hash: eh,
        attempts: attempt,
      });
      await addEvent(db, { ts: now(), kind: "done", ...ids, attempt, duration_ms: now() - row.received_at, detail: outcome });
      if (stale) await addEvent(db, { ts: now(), kind: "stale_fields_skipped", ...ids });
      log("info", "row_done", { ...ids, attempt, duration_ms: now() - started, reason: outcome });
      return null;
    } catch (e) {
      if (!(e instanceof KitError)) throw e;
      return this.handleRowError(accountId, row, e, attempt, mappingRow.version, eh);
    }
  }

  private async handleRowError(accountId: number, row: ClaimedRow, e: KitError, attempt: number, mappingVersion: number, eh: string): Promise<"batch" | "account" | null> {
    const db = this.env.DB;
    const ids = { account_id: accountId, connection_id: row.connection_id, submission_id: row.submission_id };
    log("warn", "row_error", { ...ids, attempt, error_class: e.cls, kit_status: e.status, reason: e.detail.split(":")[0] });
    switch (e.cls) {
      case "RateLimited": {
        // Not the row's fault: back to pending at the end of the pause, no attempt counted.
        await finishRow(db, row, { status: "pending", at: now(), next_attempt_at: e.until ?? now() + 60_000, last_error_class: e.cls, last_kit_status: e.status });
        return "batch";
      }
      case "Retryable": {
        const d = nextRetry(attempt, row.first_attempt_at, now());
        if (d.giveUp) {
          await finishRow(db, row, { status: "failed", at: now(), attempts: attempt, park_reason: "retry_exhausted", last_error_class: e.cls, last_kit_status: e.status });
          await addEvent(db, { ts: now(), kind: "failed", ...ids, attempt, kit_status: e.status, detail: "retry_exhausted" });
          log("error", "row_gave_up", { ...ids, attempt });
        } else {
          await finishRow(db, row, { status: "pending", at: now(), attempts: attempt, next_attempt_at: d.nextAttemptAt, last_error_class: e.cls, last_kit_status: e.status });
          await addEvent(db, { ts: now(), kind: "retry_scheduled", ...ids, attempt, kit_status: e.status });
        }
        return null;
      }
      case "AuthRevoked": {
        await setAccountStatus(db, accountId, "needs_reauth", e.detail.slice(0, 60), now());
        await finishRow(db, row, { status: "parked", at: now(), park_reason: "needs_reauth", last_error_class: e.cls, last_kit_status: e.status });
        await parkAccountRows(db, accountId, "needs_reauth");
        await addEvent(db, { ts: now(), kind: "account_needs_reauth", account_id: accountId });
        return "account";
      }
      case "AccessDenied": {
        await setAccountStatus(db, accountId, "plan_lapsed", e.detail.slice(0, 60), now(), now() + PLAN_RECHECK_MS);
        await finishRow(db, row, { status: "parked", at: now(), park_reason: "plan_lapsed", last_error_class: e.cls, last_kit_status: e.status });
        await parkAccountRows(db, accountId, "plan_lapsed");
        await addEvent(db, { ts: now(), kind: "account_plan_lapsed", account_id: accountId });
        return "account";
      }
      case "MappingBroken": {
        const reason = `mapping_broken:${e.detail}`.slice(0, 200);
        await finishRow(db, row, { status: "parked", at: now(), attempts: attempt, park_reason: reason, last_error_class: e.cls, last_kit_status: e.status, mapping_version: mappingVersion, email_hash: eh });
        await db
          .prepare("UPDATE connections SET status = 'mapping_broken', status_reason = ? WHERE id = ? AND status != 'deleted'")
          .bind(e.detail.slice(0, 200), row.connection_id)
          .run();
        await addEvent(db, { ts: now(), kind: "parked", ...ids, attempt, kit_status: e.status, detail: reason });
        return null;
      }
      case "Permanent": {
        await finishRow(db, row, { status: "failed", at: now(), attempts: attempt, park_reason: e.detail.slice(0, 200), last_error_class: e.cls, last_kit_status: e.status, mapping_version: mappingVersion });
        await addEvent(db, { ts: now(), kind: "failed", ...ids, attempt, kit_status: e.status, detail: e.detail.slice(0, 200) });
        return null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Settings page, install and uninstall helpers
  // -------------------------------------------------------------------------

  async listResources(): Promise<KitResources> {
    const api = this.api();
    const [tags, fields, sequences, forms] = [
      await api.listAll("/v4/tags", "tags"),
      await api.listAll("/v4/custom_fields", "custom_fields"),
      await api.listAll("/v4/sequences", "sequences"),
      await api.listAll("/v4/forms", "forms"),
    ];
    return {
      tags: tags.map((t) => ({ id: t.id as number, name: String(t.name ?? "") })),
      customFields: fields.map((f) => ({ id: f.id as number, key: String(f.key ?? ""), label: String(f.label ?? "") })),
      sequences: sequences.map((s) => ({ id: s.id as number, name: String(s.name ?? ""), active: typeof s.active === "boolean" ? s.active : null })),
      forms: forms.map((f) => ({ id: f.id as number, name: String(f.name ?? ""), archived: typeof f.archived === "boolean" ? f.archived : null })),
    };
  }

  /**
   * Registers a Kit webhook endpoint so a deleted tag, field or sequence shows
   * on the settings page before a submission fails. Best effort: Kit returns
   * 404 when webhooks are not enabled for the account.
   */
  async registerKitWebhook(url: string): Promise<{ ok: boolean; status: number | null }> {
    const accountId = await this.accountId();
    try {
      const res = await this.api().createWebhookEndpoint(url, KIT_WEBHOOK_EVENTS);
      const ep = (res.json as { webhook_endpoint?: { id?: number; secret?: string } } | null)?.webhook_endpoint;
      if ((res.status === 200 || res.status === 201) && typeof ep?.id === "number" && typeof ep.secret === "string") {
        const secretEnc = await seal(this.ring(), ep.secret, `kitwebhook:${accountId}`);
        await this.env.DB.prepare("UPDATE accounts SET kit_webhook_endpoint_id = ?, kit_webhook_secret_enc = ?, updated_at = ? WHERE id = ?")
          .bind(ep.id, secretEnc, now(), accountId)
          .run();
        return { ok: true, status: res.status };
      }
      log("warn", "kit_webhook_not_registered", { account_id: accountId, kit_status: res.status });
      return { ok: false, status: res.status };
    } catch (e) {
      log("warn", "kit_webhook_not_registered", { account_id: accountId, error_class: e instanceof KitError ? e.cls : "unexpected" });
      return { ok: false, status: null };
    }
  }

  /** Disconnect from our side: delete our Kit webhook, revoke both tokens, wipe them. */
  async disconnect(webhookEndpointId: number | null): Promise<void> {
    const accountId = await this.accountId();
    const t = await this.loadTokens();
    if (t && webhookEndpointId) {
      try {
        await this.api().deleteWebhookEndpoint(webhookEndpointId);
      } catch {
        /* best effort */
      }
    }
    if (t) {
      for (const [token, hint] of [
        [t.refreshToken, "refresh_token"],
        [t.accessToken, "access_token"],
      ] as const) {
        try {
          await fetch(`${this.env.KIT_API_BASE}/v4/oauth/revoke`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
            body: new URLSearchParams({ token, client_id: this.env.KIT_CLIENT_ID, client_secret: this.env.KIT_CLIENT_SECRET, token_type_hint: hint }).toString(),
            signal: AbortSignal.timeout(this.timeoutMs()),
          });
        } catch {
          log("warn", "revoke_failed", { account_id: accountId });
        }
      }
    }
    await this.ctx.storage.delete(TOKENS_KEY);
    this.tokenCache = null;
    await this.ctx.storage.deleteAlarm();
  }

  /** Re-checks a plan-lapsed account (cron, every 6 h). */
  async recheckPlan(): Promise<"active" | "still_lapsed" | "error"> {
    const accountId = await this.accountId();
    const db = this.env.DB;
    try {
      const res = await this.api().getAccount();
      if (res.status === 200) {
        const acct = (res.json as { account?: { plan?: { plan_type?: string; on_trial?: boolean; trial_lapse_date?: string | null } } })?.account;
        await db.prepare("UPDATE accounts SET status = 'active', status_reason = NULL, next_recheck_at = NULL, plan_type = ?, on_trial = ?, trial_lapse_date = ?, updated_at = ? WHERE id = ?")
          .bind(acct?.plan?.plan_type ?? null, acct?.plan?.on_trial ? 1 : 0, acct?.plan?.trial_lapse_date ?? null, now(), accountId)
          .run();
        await unparkAccountRows(db, accountId, now());
        await this.scheduleAt(now());
        return "active";
      }
      return "error";
    } catch (e) {
      if (e instanceof KitError && e.cls === "AccessDenied") {
        await db.prepare("UPDATE accounts SET next_recheck_at = ? WHERE id = ?").bind(now() + PLAN_RECHECK_MS, accountId).run();
        return "still_lapsed";
      }
      if (e instanceof KitError && e.cls === "AuthRevoked") {
        await setAccountStatus(db, accountId, "needs_reauth", e.detail.slice(0, 60), now());
        return "error";
      }
      await db.prepare("UPDATE accounts SET next_recheck_at = ? WHERE id = ?").bind(now() + 30 * 60_000, accountId).run();
      return "error";
    }
  }

  /** Staging test hook (F7 live drill): make the stored access token look expired. */
  async expireAccessToken(): Promise<boolean> {
    const t = await this.loadTokens();
    if (!t) return false;
    await this.saveTokens({ ...t, expiresAt: now() - 1 });
    return true;
  }
}

function tokensFrom(raw: TokenResponse): Tokens {
  // Lifetimes are read from every response, never hard-coded: Kit's examples
  // show 172800 s on the code exchange and 7200 s on refresh.
  const seconds = Number.isFinite(raw.expires_in) && raw.expires_in > 0 ? raw.expires_in : 3600;
  return { accessToken: raw.access_token, refreshToken: raw.refresh_token, expiresAt: now() + seconds * 1000 };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
