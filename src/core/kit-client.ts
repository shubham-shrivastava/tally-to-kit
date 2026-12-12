/**
 * Typed Kit API v4 calls and the error classifier (build plan 1.5, 1.6, 3.5).
 *
 * This module never touches tokens or the network itself. It is handed a
 * `KitCall` by the account Durable Object, which owns the token, the single
 * flight refresh, the rate budget and the 429 pause. That keeps every use of a
 * token for one account inside one object.
 */

export type ErrorClass =
  | "RateLimited" // 429, or our own budget is spent: pause the whole account
  | "Retryable" // 5xx, 413, network error, timeout: back off this row
  | "AuthRevoked" // refresh returned invalid_grant (or no tokens): account needs re-auth
  | "AccessDenied" // 401 even with a fresh token: plan lapsed / no app access
  | "MappingBroken" // a mapped tag, field, sequence or form is gone or unusable: park
  | "Permanent"; // bad data (e.g. invalid email): fail, never retry

export class KitError extends Error {
  constructor(
    readonly cls: ErrorClass,
    readonly detail: string,
    readonly status: number | null = null,
    /** For RateLimited: when the account may call Kit again. */
    readonly until: number | null = null,
  ) {
    super(`${cls}: ${detail}`);
  }
}

export interface KitResponse {
  status: number;
  text: string;
  json: unknown;
}

/**
 * Sends one request with the account's token. Throws KitError for
 * RateLimited, Retryable, AuthRevoked and AccessDenied; returns every other
 * response (2xx, 404, 422, ...) for the caller to interpret.
 */
export type KitCall = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<KitResponse>;

export interface KitSubscriber {
  id: number;
  email_address: string;
  first_name: string | null;
  state: string;
  fields: Record<string, string | null>;
}

export interface UpsertResult {
  status: number;
  subscriber: KitSubscriber;
  warnings: string[];
}

export interface Paginated<T> {
  items: T[];
}

function asObj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function parseSubscriber(json: unknown): KitSubscriber | null {
  const s = asObj(asObj(json).subscriber);
  if (typeof s.id !== "number") return null;
  return {
    id: s.id,
    email_address: typeof s.email_address === "string" ? s.email_address : "",
    first_name: typeof s.first_name === "string" ? s.first_name : null,
    state: typeof s.state === "string" ? s.state : "unknown",
    fields: asObj(s.fields) as Record<string, string | null>,
  };
}

export function parseWarnings(json: unknown): string[] {
  const w = asObj(json).warnings;
  return Array.isArray(w)
    ? w.filter((x): x is string => typeof x === "string")
    : [];
}

export function parseErrors(json: unknown): string[] {
  const e = asObj(json).errors;
  return Array.isArray(e)
    ? e.filter((x): x is string => typeof x === "string")
    : [];
}

export interface BulkTagFailure {
  errors: string[];
  tagId: number | null;
  subscriberId: number | null;
}

export function parseBulkTagFailures(json: unknown): BulkTagFailure[] {
  const f = asObj(json).failures;
  if (!Array.isArray(f)) return [];
  return f.map((x) => {
    const o = asObj(x);
    const t = asObj(o.tagging);
    return {
      errors: Array.isArray(o.errors)
        ? o.errors.filter((e): e is string => typeof e === "string")
        : [],
      tagId: typeof t.tag_id === "number" ? t.tag_id : null,
      subscriberId:
        typeof t.subscriber_id === "number" ? t.subscriber_id : null,
    };
  });
}

/** Status-code part of the classifier, shared by every call site. */
export function classifyStatus(status: number): ErrorClass | "ok" | "caller" {
  if (status >= 200 && status < 300) return "ok";
  if (status === 429) return "RateLimited";
  if (status === 413 || status >= 500) return "Retryable";
  if (status === 401) return "AccessDenied"; // only reached after the refresh-and-retry in the transport
  return "caller"; // 404, 422 and other 4xx depend on the call
}

/**
 * The calls the processor and the settings page use. Each write is idempotent
 * on Kit's side (upsert by email; 200 for "already tagged / already in sequence
 * / already on form"), so re-running a half-done plan is safe.
 * TODO(probe P3): pin with recorded fixtures that each repeated write returns
 * 200 and changes nothing.
 */
export class KitApi {
  constructor(private readonly call: KitCall) {}

  async upsertSubscriber(input: {
    email: string;
    firstName: string | null;
    fields: Record<string, string>;
  }): Promise<KitResponse> {
    const body: Record<string, unknown> = { email_address: input.email };
    if (input.firstName !== null) body.first_name = input.firstName;
    if (Object.keys(input.fields).length) body.fields = input.fields;
    return this.call("POST", "/v4/subscribers", body);
  }

  async updateSubscriber(
    id: number,
    input: {
      email: string;
      firstName: string | null;
      fields: Record<string, string>;
    },
  ): Promise<KitResponse> {
    // The PUT schema marks email_address required. first_name is only sent
    // when mapped.
    // TODO(probe P12): does a PUT without first_name clear an existing first name?
    const body: Record<string, unknown> = {
      email_address: input.email,
      fields: input.fields,
    };
    if (input.firstName !== null) body.first_name = input.firstName;
    return this.call("PUT", `/v4/subscribers/${id}`, body);
  }

  tagSubscriber(tagId: number, subscriberId: number): Promise<KitResponse> {
    return this.call(
      "POST",
      `/v4/tags/${tagId}/subscribers/${subscriberId}`,
      {},
    );
  }

  bulkTag(
    taggings: Array<{ tag_id: number; subscriber_id: number }>,
  ): Promise<KitResponse> {
    return this.call("POST", "/v4/bulk/tags/subscribers", { taggings });
  }

  addToSequence(
    sequenceId: number,
    subscriberId: number,
  ): Promise<KitResponse> {
    return this.call(
      "POST",
      `/v4/sequences/${sequenceId}/subscribers/${subscriberId}`,
      {},
    );
  }

  addToForm(
    formId: number,
    subscriberId: number,
    referrer: string,
  ): Promise<KitResponse> {
    return this.call(
      "POST",
      `/v4/forms/${formId}/subscribers/${subscriberId}`,
      { referrer },
    );
  }

  getAccount(): Promise<KitResponse> {
    return this.call("GET", "/v4/account");
  }

  /** Follows Kit's cursor pagination (per_page max 1000). */
  async listAll(
    path: string,
    key: string,
    extraQuery = "",
  ): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let after: string | null = null;
    for (let page = 0; page < 50; page++) {
      const q = `per_page=1000${extraQuery}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
      const res = await this.call("GET", `${path}?${q}`);
      if (res.status !== 200)
        throw new KitError(
          "Retryable",
          `list ${path} returned ${res.status}`,
          res.status,
        );
      const body = asObj(res.json);
      const items = body[key];
      if (Array.isArray(items)) for (const it of items) out.push(asObj(it));
      const pg = asObj(body.pagination);
      if (pg.has_next_page === true && typeof pg.end_cursor === "string")
        after = pg.end_cursor;
      else break;
    }
    return out;
  }

  async listCustomFieldKeys(): Promise<Set<string>> {
    const fields = await this.listAll("/v4/custom_fields", "custom_fields");
    return new Set(
      fields
        .map((f) => f.key)
        .filter((k): k is string => typeof k === "string"),
    );
  }

  createWebhookEndpoint(url: string, events: string[]): Promise<KitResponse> {
    return this.call("POST", "/v4/webhook_endpoints", { url, events });
  }

  deleteWebhookEndpoint(id: number): Promise<KitResponse> {
    return this.call("DELETE", `/v4/webhook_endpoints/${id}`);
  }
}

/** Kit webhook events that tell us a mapping just broke (build plan 1.7). */
export const KIT_WEBHOOK_EVENTS = [
  "tag.deleted",
  "custom_field.deleted",
  "sequence.deleted",
  "sequence.disabled",
];
