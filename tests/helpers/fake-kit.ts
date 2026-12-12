/**
 * A stateful fake of the parts of Kit API v4 this app uses, served through
 * MSW. It is written from Kit's docs, not from our client: it shares no code
 * with src/core/kit-client.ts or the AccountDO. Its response shapes are held
 * to the synthetic fixtures by tests/contract/fake-kit-conformance.test.ts.
 *
 * What it models, because the fault suite depends on it:
 *  - single-use refresh tokens: reusing one returns invalid_grant,
 *  - 600 requests per 60 s per access token, then 429 "Retry later" with no Retry-After,
 *  - upsert semantics (201 new, 200 existing), unknown custom field keys,
 *    10-field async threshold, idempotent tag / sequence / form adds,
 *  - deleted tags (404 on single tag, failures[] on bulk), inactive sequences,
 *    archived forms (422),
 *  - scripted faults: any status, network errors, and "apply then hang" (the
 *    write lands but the response never arrives in time).
 */
import { http, HttpResponse, delay, type HttpHandler } from "msw";

export const KIT_BASE = "https://api.kit.com";

interface Sub {
  id: number;
  email_address: string;
  first_name: string | null;
  state: string;
  created_at: string;
  fields: Record<string, string | null>;
}

type Fault =
  | {
      match: (m: string, p: string) => boolean;
      remaining: number;
      kind: "status";
      status: number;
      text?: string;
    }
  | {
      match: (m: string, p: string) => boolean;
      remaining: number;
      kind: "network";
    }
  | {
      match: (m: string, p: string) => boolean;
      remaining: number;
      kind: "applyThenHang";
      ms: number;
    };

export interface RequestLogEntry {
  method: string;
  path: string;
  at: number;
  token: string | null;
  status: number;
}

export interface FakeKitOptions {
  now: () => number;
  accountId?: number;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
}

export class FakeKit {
  readonly now: () => number;
  readonly accountId: number;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;

  // Behaviour switches for undocumented or conflicting points (probes).
  /** P1: 'warnings' (schema) or 'error' (summary) for unknown custom field keys. */
  unknownFieldMode: "warnings" | "error" = "warnings";
  /** P2: does the upsert apply fields to an existing subscriber? */
  upsertAppliesFieldsToExisting = true;
  rateLimitPerMinute = 600;
  planLapsed = false;
  webhooksEnabled = true;
  codeTtlSec = 172800;
  refreshTtlSec = 7200;

  // Data
  tags = new Map<number, string>();
  customFields = new Map<string, { id: number; label: string }>();
  sequences = new Map<number, { name: string; active: boolean }>();
  forms = new Map<number, { name: string; archived: boolean }>();
  subscribers = new Map<number, Sub>();
  taggings = new Set<string>();
  sequenceMembers = new Set<string>();
  formMembers = new Set<string>();
  webhookEndpoints = new Map<
    number,
    { url: string; events: string[]; secret: string }
  >();
  pendingAsyncFields: Array<{ id: number; fields: Record<string, string> }> =
    [];

  // Auth state
  private codes = new Map<string, boolean>();
  accessTokens = new Map<string, { expiresAt: number; revoked: boolean }>();
  refreshTokens = new Map<string, { used: boolean; revoked: boolean }>();
  private rate = new Map<string, number[]>();

  // Logs
  requests: RequestLogEntry[] = [];
  refreshCalls = 0;
  revokeCalls = 0;
  private faults: Fault[] = [];
  private loseNextRefreshResponse = false;
  private nextId = 1000;

  constructor(opts: FakeKitOptions) {
    this.now = opts.now;
    this.accountId =
      opts.accountId ?? 4000 + Math.floor(Math.random() * 1_000_000);
    this.clientId = opts.clientId ?? "synthetic-client-id";
    this.clientSecret = opts.clientSecret ?? "synthetic-client-secret";
    this.redirectUri = opts.redirectUri ?? "https://t2k.test/kit/callback";
  }

  // ------------------------------------------------------------ seeding
  addTag(name: string): number {
    const id = this.nextId++;
    this.tags.set(id, name);
    return id;
  }
  addField(key: string, label = key): number {
    const id = this.nextId++;
    this.customFields.set(key, { id, label });
    return id;
  }
  addSequence(name: string, active = true): number {
    const id = this.nextId++;
    this.sequences.set(id, { name, active });
    return id;
  }
  addForm(name: string, archived = false): number {
    const id = this.nextId++;
    this.forms.set(id, { name, archived });
    return id;
  }
  /** What the creator does in Kit's UI. Like Kit, removes the tag from every subscriber. */
  deleteTag(id: number): void {
    this.tags.delete(id);
    for (const t of [...this.taggings])
      if (t.startsWith(`${id}:`)) this.taggings.delete(t);
  }
  deleteField(key: string): void {
    this.customFields.delete(key);
  }
  issueCode(): string {
    const code = `code-${this.nextId++}`;
    this.codes.set(code, false);
    return code;
  }

  // ------------------------------------------------------------ faults
  fail(
    match: string | RegExp | ((m: string, p: string) => boolean),
    times: number,
    status: number,
    text?: string,
  ): void {
    this.faults.push({
      match: matcher(match),
      remaining: times,
      kind: "status",
      status,
      text,
    });
  }
  failNetwork(
    match: string | RegExp | ((m: string, p: string) => boolean),
    times: number,
  ): void {
    this.faults.push({
      match: matcher(match),
      remaining: times,
      kind: "network",
    });
  }
  applyThenHang(
    match: string | RegExp | ((m: string, p: string) => boolean),
    times: number,
    ms: number,
  ): void {
    this.faults.push({
      match: matcher(match),
      remaining: times,
      kind: "applyThenHang",
      ms,
    });
  }
  /** F8: Kit rotates the pair, but the response never reaches us. */
  loseNextRefresh(): void {
    this.loseNextRefreshResponse = true;
  }
  clearFaults(): void {
    this.faults = [];
  }
  /** Simulates the creator uninstalling the app in Kit: every token is revoked. */
  revokeEverything(): void {
    for (const v of this.accessTokens.values()) v.revoked = true;
    for (const v of this.refreshTokens.values()) v.revoked = true;
  }
  /** Ages every access token so the next call gets a 401. */
  expireAllAccessTokens(): void {
    for (const v of this.accessTokens.values()) v.expiresAt = this.now() - 1;
  }

  // ------------------------------------------------------------ queries for assertions
  subscriberByEmail(email: string): Sub | undefined {
    for (const s of this.subscribers.values())
      if (s.email_address === email.toLowerCase()) return s;
    return undefined;
  }
  tagsOf(subId: number): number[] {
    return [...this.taggings]
      .filter((t) => t.endsWith(`:${subId}`))
      .map((t) => Number(t.split(":")[0]));
  }
  apiCalls(filter?: (r: RequestLogEntry) => boolean): RequestLogEntry[] {
    return this.requests.filter(
      (r) => !r.path.startsWith("/v4/oauth/") && (!filter || filter(r)),
    );
  }
  flushAsyncFields(): void {
    for (const p of this.pendingAsyncFields) {
      const s = this.subscribers.get(p.id);
      if (s) Object.assign(s.fields, p.fields);
    }
    this.pendingAsyncFields = [];
  }

  // ------------------------------------------------------------ MSW
  handlers(): HttpHandler[] {
    return [
      http.all(`${KIT_BASE}/*`, ({ request }) =>
        this.handle(request as unknown as Request),
      ),
    ];
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const auth = request.headers.get("Authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    const entry: RequestLogEntry = {
      method,
      path: path + url.search,
      at: this.now(),
      token,
      status: 0,
    };
    this.requests.push(entry);

    const fault = this.faults.find(
      (f) => f.remaining > 0 && f.match(method, path),
    );
    if (fault) fault.remaining--;
    if (fault?.kind === "status") {
      entry.status = fault.status;
      if (fault.status === 429)
        return new HttpResponse(fault.text ?? "Retry later", {
          status: 429,
          headers: { "Content-Type": "text/plain" },
        });
      return HttpResponse.json(
        { errors: [fault.text ?? "Internal server error"] },
        { status: fault.status },
      );
    }
    if (fault?.kind === "network") {
      entry.status = -1;
      return HttpResponse.error();
    }

    const res = await this.route(method, path, url, request, token);
    entry.status = res.status;
    if (fault?.kind === "applyThenHang") {
      entry.status = -2;
      await delay(fault.ms);
    }
    return res;
  }

  private async route(
    method: string,
    path: string,
    url: URL,
    request: Request,
    token: string | null,
  ): Promise<Response> {
    if (path === "/v4/oauth/token" && method === "POST")
      return this.token(request);
    if (path === "/v4/oauth/revoke" && method === "POST")
      return this.revoke(request);

    // Bearer auth for everything else.
    const at = token ? this.accessTokens.get(token) : undefined;
    if (!at || at.revoked)
      return HttpResponse.json(
        { errors: ["The access token is invalid"] },
        { status: 401 },
      );
    if (at.expiresAt <= this.now())
      return HttpResponse.json(
        { errors: ["The access token expired"] },
        { status: 401 },
      );
    if (this.planLapsed)
      return HttpResponse.json(
        { errors: ["This account does not have access to apps"] },
        { status: 401 },
      );
    // 600 requests per rolling 60 s, per access token.
    const window = (this.rate.get(token!) ?? []).filter(
      (t) => t > this.now() - 60_000,
    );
    if (window.length >= this.rateLimitPerMinute) {
      this.rate.set(token!, window);
      return new HttpResponse("Retry later", {
        status: 429,
        headers: { "Content-Type": "text/plain" },
      });
    }
    window.push(this.now());
    this.rate.set(token!, window);

    const body =
      method === "GET" || method === "DELETE"
        ? null
        : await request.json().catch(() => null);
    let m: RegExpExecArray | null;
    if (path === "/v4/account" && method === "GET") return this.getAccount();
    if (path === "/v4/subscribers" && method === "POST")
      return this.upsert(body);
    if ((m = /^\/v4\/subscribers\/(\d+)$/.exec(path)) && method === "PUT")
      return this.update(Number(m[1]), body);
    if ((m = /^\/v4\/subscribers\/(\d+)$/.exec(path)) && method === "GET") {
      const s = this.subscribers.get(Number(m[1]));
      return s ? HttpResponse.json({ subscriber: { ...s } }) : notFound();
    }
    if (
      (m = /^\/v4\/subscribers\/(\d+)\/tags$/.exec(path)) &&
      method === "GET"
    ) {
      const tags = this.tagsOf(Number(m[1])).map((id) => ({
        id,
        name: this.tags.get(id),
        tagged_at: "2026-12-12T00:00:00Z",
      }));
      return HttpResponse.json({ tags, pagination: page(false) });
    }
    if (
      (m = /^\/v4\/tags\/(\d+)\/subscribers\/(\d+)$/.exec(path)) &&
      method === "POST"
    )
      return this.tag(Number(m[1]), Number(m[2]));
    if (path === "/v4/bulk/tags/subscribers" && method === "POST")
      return this.bulkTag(body);
    if (
      (m = /^\/v4\/sequences\/(\d+)\/subscribers\/(\d+)$/.exec(path)) &&
      method === "POST"
    )
      return this.addSeq(Number(m[1]), Number(m[2]));
    if (
      (m = /^\/v4\/forms\/(\d+)\/subscribers\/(\d+)$/.exec(path)) &&
      method === "POST"
    )
      return this.addForm_(Number(m[1]), Number(m[2]), body);
    if (path === "/v4/tags" && method === "GET")
      return this.list(
        url,
        "tags",
        [...this.tags].map(([id, name]) => ({
          id,
          name,
          created_at: "2026-12-12T00:00:00Z",
        })),
      );
    if (path === "/v4/custom_fields" && method === "GET")
      return this.list(
        url,
        "custom_fields",
        [...this.customFields].map(([key, f]) => ({
          id: f.id,
          name: `ck_field_${f.id}_${key}`,
          key,
          label: f.label,
        })),
      );
    if (path === "/v4/sequences" && method === "GET")
      return this.list(
        url,
        "sequences",
        [...this.sequences].map(([id, s]) => ({
          id,
          name: s.name,
          hold: false,
          repeat: false,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
          email_address: null,
          email_template_id: null,
          email_count: 1,
          subscriber_count: 0,
          send_days: ["monday"],
          send_hour: 11,
          time_zone: "UTC",
          active: s.active,
          exclude_subscriber_sources: [],
        })),
      );
    if (path === "/v4/forms" && method === "GET")
      return this.list(
        url,
        "forms",
        [...this.forms].map(([id, f]) => ({
          id,
          name: f.name,
          created_at: "2026-12-12T00:00:00Z",
          type: "embed",
          format: null,
          embed_js: `https://forms.example.com/${id}/index.js`,
          embed_url: `https://forms.example.com/${id}`,
          archived: f.archived,
          uid: String(id),
        })),
      );
    if (path === "/v4/webhook_endpoints" && method === "POST") {
      if (!this.webhooksEnabled) return notFound();
      const b = body as { url?: string; events?: string[] } | null;
      if (!b?.url || !Array.isArray(b.events) || !b.events.length)
        return HttpResponse.json(
          { errors: ["events must include at least one event type"] },
          { status: 422 },
        );
      const id = this.nextId++;
      const secret = `fake-endpoint-secret-${id}`;
      this.webhookEndpoints.set(id, { url: b.url, events: b.events, secret });
      return HttpResponse.json(
        {
          webhook_endpoint: {
            id,
            name: `Webhook ${id}`,
            url: b.url,
            events: b.events,
            status: "active",
            source: "app",
            description: null,
            created_by_app: null,
            created_at: "2026-12-12T00:00:00Z",
            previous_secret_expires_at: null,
            secret,
          },
        },
        { status: 201 },
      );
    }
    if (
      (m = /^\/v4\/webhook_endpoints\/(\d+)$/.exec(path)) &&
      method === "DELETE"
    ) {
      return this.webhookEndpoints.delete(Number(m[1]))
        ? new HttpResponse(null, { status: 204 })
        : notFound();
    }
    return notFound();
  }

  // ------------------------------------------------------------ OAuth
  private issuePair(ttlSec: number) {
    const access_token = `at-${crypto.randomUUID()}`;
    const refresh_token = `rt-${crypto.randomUUID()}`;
    this.accessTokens.set(access_token, {
      expiresAt: this.now() + ttlSec * 1000,
      revoked: false,
    });
    this.refreshTokens.set(refresh_token, { used: false, revoked: false });
    return {
      access_token,
      token_type: "Bearer",
      expires_in: ttlSec,
      refresh_token,
      scope: "public",
      created_at: Math.floor(this.now() / 1000),
    };
  }

  private async token(request: Request): Promise<Response> {
    const ct = request.headers.get("Content-Type") ?? "";
    const raw = await request.text();
    const b = (
      ct.includes("application/json")
        ? JSON.parse(raw)
        : Object.fromEntries(new URLSearchParams(raw))
    ) as Record<string, string>;
    const invalid = (d: string) =>
      HttpResponse.json(
        { error: "invalid_grant", error_description: d },
        { status: 400 },
      );
    if (b.client_id !== this.clientId)
      return HttpResponse.json({ error: "invalid_client" }, { status: 401 });
    if (b.client_secret !== undefined && b.client_secret !== this.clientSecret)
      return HttpResponse.json({ error: "invalid_client" }, { status: 401 });
    if (b.grant_type === "authorization_code") {
      if (b.client_secret !== this.clientSecret)
        return HttpResponse.json({ error: "invalid_client" }, { status: 401 });
      if (!b.code || this.codes.get(b.code) !== false)
        return invalid("bad code");
      if (b.redirect_uri !== this.redirectUri)
        return invalid("redirect_uri mismatch");
      this.codes.set(b.code, true);
      return HttpResponse.json(this.issuePair(this.codeTtlSec));
    }
    if (b.grant_type === "refresh_token") {
      this.refreshCalls++;
      const rt = b.refresh_token
        ? this.refreshTokens.get(b.refresh_token)
        : undefined;
      if (!rt || rt.used || rt.revoked)
        return invalid("refresh token reused or revoked");
      rt.used = true; // single-use
      const pair = this.issuePair(this.refreshTtlSec);
      if (this.loseNextRefreshResponse) {
        this.loseNextRefreshResponse = false;
        return HttpResponse.error();
      }
      return HttpResponse.json(pair);
    }
    return HttpResponse.json(
      { error: "unsupported_grant_type" },
      { status: 400 },
    );
  }

  private async revoke(request: Request): Promise<Response> {
    this.revokeCalls++;
    const b = Object.fromEntries(new URLSearchParams(await request.text()));
    if (b.client_id !== this.clientId || b.client_secret !== this.clientSecret)
      return HttpResponse.json({ error: "invalid_client" }, { status: 401 });
    const a = this.accessTokens.get(b.token ?? "");
    if (a) a.revoked = true;
    const r = this.refreshTokens.get(b.token ?? "");
    if (r) r.revoked = true;
    return HttpResponse.json({}); // RFC 7009: 200 even for unknown tokens
  }

  // ------------------------------------------------------------ resources
  private getAccount(): Response {
    return HttpResponse.json({
      user: { email: "owner@example.com", id: this.accountId },
      account: {
        id: this.accountId,
        name: "Fake Creator",
        plan_type: "creator",
        primary_email_address: "owner@example.com",
        created_at: "2026-12-12T00:00:00Z",
        timezone: { name: "UTC", friendly_name: "UTC", utc_offset: "+00:00" },
        sending_addresses: [],
        plan: {
          plan_type: "creator",
          interval: "month",
          subscriber_limit: 1000,
          on_trial: true,
          trial_lapse_date: "2026-12-26",
          renews_at: null,
          cancels_at: null,
        },
      },
    });
  }

  private checkFields(
    fields: unknown,
  ): { ok: Record<string, string>; unknown: string[] } | Response {
    const ok: Record<string, string> = {};
    const unknown: string[] = [];
    if (fields === undefined || fields === null) return { ok, unknown };
    if (typeof fields !== "object")
      return HttpResponse.json(
        { errors: ["fields must be an object"] },
        { status: 422 },
      );
    for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
      if (!this.customFields.has(k)) unknown.push(k);
      else ok[k] = String(v);
    }
    if (unknown.length && this.unknownFieldMode === "error")
      return HttpResponse.json(
        { errors: [`Custom field ${unknown[0]} does not exist`] },
        { status: 422 },
      );
    return { ok, unknown };
  }

  private upsert(body: unknown): Response {
    const b = (body ?? {}) as {
      email_address?: string;
      first_name?: string | null;
      state?: string;
      fields?: unknown;
    };
    if (!b.email_address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email_address))
      return HttpResponse.json(
        { errors: ["Email address is invalid"] },
        { status: 422 },
      );
    const f = this.checkFields(b.fields);
    if (f instanceof Response) return f;
    const count = Object.keys(f.ok).length + f.unknown.length;
    const existing = this.subscriberByEmail(b.email_address);
    let sub: Sub;
    let status: number;
    if (existing) {
      sub = existing;
      if (b.first_name !== undefined) sub.first_name = b.first_name;
      if (this.upsertAppliesFieldsToExisting)
        this.applyFields(sub, f.ok, count);
      status = 200;
    } else {
      sub = {
        id: this.nextId++,
        email_address: b.email_address.toLowerCase(),
        first_name: b.first_name ?? null,
        state: b.state ?? "active",
        created_at: "2026-12-12T00:00:00Z",
        fields: {},
      };
      for (const k of this.customFields.keys()) sub.fields[k] = null;
      this.subscribers.set(sub.id, sub);
      this.applyFields(sub, f.ok, count);
      status = 201;
    }
    if (count > 10) status = 202;
    const out: Record<string, unknown> = {
      subscriber: { ...sub, fields: { ...sub.fields } },
    };
    if (f.unknown.length)
      out.warnings = f.unknown.map((k) => `Unknown custom field: ${k}`);
    return HttpResponse.json(out, { status });
  }

  private applyFields(
    sub: Sub,
    fields: Record<string, string>,
    count: number,
  ): void {
    if (count > 10)
      this.pendingAsyncFields.push({ id: sub.id, fields }); // written later, like Kit's 202
    else Object.assign(sub.fields, fields);
  }

  private update(id: number, body: unknown): Response {
    const sub = this.subscribers.get(id);
    if (!sub) return notFound();
    const b = (body ?? {}) as {
      email_address?: string;
      first_name?: string | null;
      fields?: unknown;
    };
    if (!b.email_address)
      return HttpResponse.json(
        { errors: ["email_address is required"] },
        { status: 422 },
      );
    const f = this.checkFields(b.fields);
    if (f instanceof Response) return f;
    if (b.first_name !== undefined) sub.first_name = b.first_name;
    const count = Object.keys(f.ok).length + f.unknown.length;
    this.applyFields(sub, f.ok, count);
    const out: Record<string, unknown> = {
      subscriber: { ...sub, fields: { ...sub.fields } },
    };
    if (f.unknown.length)
      out.warnings = f.unknown.map((k) => `Unknown custom field: ${k}`);
    return HttpResponse.json(out, { status: count > 10 ? 202 : 200 });
  }

  private tag(tagId: number, subId: number): Response {
    const sub = this.subscribers.get(subId);
    if (!this.tags.has(tagId) || !sub) return notFound();
    const key = `${tagId}:${subId}`;
    const already = this.taggings.has(key);
    this.taggings.add(key);
    return HttpResponse.json(
      { subscriber: { ...sub, tagged_at: "2026-12-12T00:00:00Z" } },
      { status: already ? 200 : 201 },
    );
  }

  private bulkTag(body: unknown): Response {
    const taggings = (
      body as {
        taggings?: Array<{ tag_id: number; subscriber_id: number }>;
      } | null
    )?.taggings;
    if (!Array.isArray(taggings) || !taggings.length)
      return HttpResponse.json(
        { errors: ["taggings must be a non-empty array"] },
        { status: 422 },
      );
    if (taggings.length > 100) return HttpResponse.json({}, { status: 202 });
    const subscribers: unknown[] = [];
    const failures: unknown[] = [];
    for (const t of taggings) {
      const sub = this.subscribers.get(t.subscriber_id);
      if (!this.tags.has(t.tag_id))
        failures.push({
          errors: ["Tag does not exist"],
          tagging: { tag_id: null, subscriber_id: t.subscriber_id },
        });
      else if (!sub)
        failures.push({
          errors: ["Subscriber does not exist"],
          tagging: { tag_id: t.tag_id, subscriber_id: null },
        });
      else {
        this.taggings.add(`${t.tag_id}:${t.subscriber_id}`);
        subscribers.push({
          id: sub.id,
          first_name: sub.first_name,
          email_address: sub.email_address,
          created_at: sub.created_at,
          tagged_at: "2026-12-12T00:00:00Z",
        });
      }
    }
    return HttpResponse.json({ subscribers, failures });
  }

  private addSeq(seqId: number, subId: number): Response {
    const seq = this.sequences.get(seqId);
    const sub = this.subscribers.get(subId);
    if (!seq || !sub) return notFound();
    if (!seq.active)
      return HttpResponse.json(
        { errors: ["Sequence is inactive"] },
        { status: 422 },
      );
    const key = `${seqId}:${subId}`;
    const already = this.sequenceMembers.has(key);
    this.sequenceMembers.add(key);
    return HttpResponse.json(
      { subscriber: { ...sub, added_at: "2026-12-12T00:00:00Z" } },
      { status: already ? 200 : 201 },
    );
  }

  private addForm_(formId: number, subId: number, body: unknown): Response {
    const form = this.forms.get(formId);
    const sub = this.subscribers.get(subId);
    if (!form || !sub) return notFound();
    const referrer = (body as { referrer?: unknown } | null)?.referrer;
    if (typeof referrer !== "string")
      return HttpResponse.json(
        { errors: ["referrer is required"] },
        { status: 422 },
      );
    if (form.archived)
      return HttpResponse.json(
        { errors: ["Form is archived"] },
        { status: 422 },
      );
    const key = `${formId}:${subId}`;
    const already = this.formMembers.has(key);
    this.formMembers.add(key);
    return HttpResponse.json(
      {
        subscriber: {
          ...sub,
          added_at: "2026-12-12T00:00:00Z",
          referrer,
          referrer_utm_parameters: {
            source: "",
            medium: "",
            campaign: "",
            term: "",
            content: "",
          },
        },
      },
      { status: already ? 200 : 201 },
    );
  }

  /** Cursor pagination as documented: per_page (max 1000), after = end_cursor. */
  private list(url: URL, key: string, items: unknown[]): Response {
    const perPage = Math.min(
      Number(url.searchParams.get("per_page") ?? "500"),
      1000,
    );
    const after = url.searchParams.get("after");
    const start = after ? Number(atob(after)) + 1 : 0;
    const slice = items.slice(start, start + perPage);
    const last = start + slice.length - 1;
    return HttpResponse.json({
      [key]: slice,
      pagination: {
        has_previous_page: start > 0,
        has_next_page: last < items.length - 1,
        start_cursor: btoa(String(start)),
        end_cursor: btoa(String(last)),
        per_page: perPage,
      },
    });
  }
}

function notFound(): Response {
  return HttpResponse.json({ errors: ["Not Found"] }, { status: 404 });
}

function page(next: boolean) {
  return {
    has_previous_page: false,
    has_next_page: next,
    start_cursor: null,
    end_cursor: null,
    per_page: 500,
  };
}

function matcher(
  m: string | RegExp | ((method: string, path: string) => boolean),
): (method: string, path: string) => boolean {
  if (typeof m === "function") return m;
  if (typeof m === "string")
    return (method, path) =>
      `${method} ${path}`.startsWith(m) || path.startsWith(m);
  return (method, path) => m.test(`${method} ${path}`);
}
