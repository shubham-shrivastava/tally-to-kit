import { z } from "zod";

/**
 * Typed Kit API v4 calls and the error classifier.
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

const SubscriberBody = z.object({
  subscriber: z.object({
    id: z.number(),
    state: z.string(),
    fields: z.record(z.string(), z.string().nullable()).default({}),
  }),
});
const StringList = z.array(z.string()).catch([]);
const BulkTagBody = z.object({
  failures: z
    .array(
      z.object({
        errors: StringList,
        tagging: z.object({ tag_id: z.number().nullable() }),
      }),
    )
    .catch([]),
});

export type KitSubscriber = z.infer<typeof SubscriberBody>["subscriber"];

export function parseSubscriber(json: unknown): KitSubscriber | null {
  return SubscriberBody.safeParse(json).data?.subscriber ?? null;
}

export function parseWarnings(json: unknown): string[] {
  return (
    z.object({ warnings: StringList }).safeParse(json).data?.warnings ?? []
  );
}

export function parseErrors(json: unknown): string[] {
  return z.object({ errors: StringList }).safeParse(json).data?.errors ?? [];
}

/** Bulk tag `failures`; a deleted tag shows as `tag_id: null` with "Tag does not exist". */
export function parseBulkTagFailures(
  json: unknown,
): Array<{ errors: string[]; tagId: number | null }> {
  const failures = BulkTagBody.safeParse(json).data?.failures ?? [];
  return failures.map((f) => ({ errors: f.errors, tagId: f.tagging.tag_id }));
}

const ListBody = z.record(z.string(), z.unknown());
const ListItems = z.array(z.record(z.string(), z.unknown()));
const PageInfo = z.object({
  pagination: z.object({
    has_next_page: z.boolean(),
    end_cursor: z.string().nullable(),
  }),
});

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
    // TODO(probe P11): does a PUT without first_name clear an existing first name?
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
  ): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let after = "";
    for (let page = 0; page < 50; page++) {
      const cursor = after ? `&after=${encodeURIComponent(after)}` : "";
      const res = await this.call("GET", `${path}?per_page=1000${cursor}`);
      if (res.status !== 200)
        throw new KitError(
          "Retryable",
          `list ${path} returned ${res.status}`,
          res.status,
        );
      const body = ListBody.parse(res.json);
      out.push(...ListItems.parse(body[key]));
      const { pagination } = PageInfo.parse(body);
      if (!pagination.has_next_page || !pagination.end_cursor) break;
      after = pagination.end_cursor;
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

/** Kit webhook events that tell us a mapping just broke. */
export const KIT_WEBHOOK_EVENTS = [
  "tag.deleted",
  "custom_field.deleted",
  "sequence.deleted",
  "sequence.disabled",
];
