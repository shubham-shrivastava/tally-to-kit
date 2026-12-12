/**
 * Kit API v4 calls, and what each kind of failure means for a submission.
 */
import { z } from "zod";
import { KIT_API, type Env } from "./env";
import { tokensFor } from "./tokens";

/**
 * - retry: Kit is down, slow or unreachable. Try again later.
 * - rate_limited: Kit said 429. Stop calling Kit for this batch.
 * - park: Kit refused this write (a deleted tag, field, sequence or form,
 *   or bad data). Wait for the creator.
 * - needs_reauth: Kit refused our tokens. The creator must sign in again.
 * - no_access: Kit refused even a fresh token (for example a lapsed plan).
 */
export type Problem =
  "retry" | "rate_limited" | "park" | "needs_reauth" | "no_access";

export class KitError extends Error {
  constructor(
    readonly problem: Problem,
    message: string,
  ) {
    super(message);
  }
}

/** One Kit API call. Returns the JSON body of a 2xx; throws KitError otherwise. */
export type KitCall = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<unknown>;

/**
 * Calls Kit as one account. The token is fetched once and kept for the
 * following calls; a 401 gets one token refresh and one retry.
 */
export function kitFor(env: Env, accountId: number): KitCall {
  const tokens = tokensFor(env, accountId);
  let current: string | null = null;
  return async (method, path, body) => {
    // `used` is this call's token; `current` may change under parallel calls.
    const used = (current ??= await tokens.accessToken());
    if (!used) throw new KitError("needs_reauth", "no Kit tokens");
    let res = await send(method, path, body, used);
    if (res.status === 401) {
      current = await tokens.accessToken(used);
      if (!current)
        throw new KitError("needs_reauth", "Kit refused the refresh");
      res = await send(method, path, body, current);
      if (res.status === 401)
        throw new KitError("no_access", "Kit refused a fresh token");
    }
    return check(`${method} ${path}`, res.status, await readJson(res));
  };
}

async function send(
  method: string,
  path: string,
  body: unknown,
  token: string,
): Promise<Response> {
  try {
    return await fetch(`${KIT_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new KitError("retry", `${method} ${path}: no answer from Kit`);
  }
}

const readJson = (res: Response) => res.json().catch(() => null);

const Messages = z.object({
  errors: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
});

/** Turns a Kit answer into its body, or the KitError it means. */
export function check(call: string, status: number, body: unknown): unknown {
  const { errors = [], warnings = [] } = Messages.catch({}).parse(body);
  if (status === 429) throw new KitError("rate_limited", `${call}: 429`);
  if (status >= 500) throw new KitError("retry", `${call}: ${status}`);
  if (status >= 400)
    throw new KitError("park", `${call}: ${status} ${errors.join("; ")}`);
  // Kit drops an unknown custom field key and reports it here.
  if (warnings.length)
    throw new KitError("park", `${call}: ${warnings.join("; ")}`);
  return body;
}

const Page = z.object({
  pagination: z.object({
    has_next_page: z.boolean(),
    end_cursor: z.string().nullable(),
  }),
});

/** Every item of a Kit list (tags, custom fields, ...), following the cursor. */
export async function listAll(
  kit: KitCall,
  path: string,
  key: string,
): Promise<Array<Record<string, unknown>>> {
  const items: Array<Record<string, unknown>> = [];
  let after = "";
  do {
    const body = (await kit("GET", `${path}?per_page=1000${after}`)) as Record<
      string,
      unknown
    >;
    items.push(...z.array(z.record(z.string(), z.unknown())).parse(body[key]));
    const { pagination } = Page.parse(body);
    after = pagination.has_next_page
      ? `&after=${encodeURIComponent(pagination.end_cursor ?? "")}`
      : "";
  } while (after);
  return items;
}
