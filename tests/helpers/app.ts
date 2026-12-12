/**
 * Drives the real Worker the way Kit, Tally and a creator would: through its
 * HTTP routes, D1, the account Durable Object's alarm, and the fake Kit.
 */
import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import tallyFixture from "../fixtures/tally/form-response-all-types.json";
import { now } from "../../src/core/runtime";
import { FakeKit } from "./fake-kit";
import { network } from "./network";

export const ORIGIN = "https://t2k.test";

export function newFakeKit(
  opts: Partial<ConstructorParameters<typeof FakeKit>[0]> = {},
): FakeKit {
  const fake = new FakeKit({ now, ...opts });
  network.use(...fake.handlers());
  return fake;
}

export async function call(
  path: string,
  init: RequestInit & { cookie?: string } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.method && init.method !== "GET" && !headers.has("Origin"))
    headers.set("Origin", ORIGIN);
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" }),
  );
}

function cookiesFrom(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const [k, ...v] = pair!.split("=");
    out[k!.trim()] = v.join("=");
  }
  return out;
}

/** Full install through Kit's flow: /kit/install -> authorize -> /kit/callback. Returns the session cookie. */
export async function install(
  fake: FakeKit,
  kitRedirect = "https://app.kit.com/apps/123?success=true",
): Promise<{ cookie: string; location: string }> {
  const start = await call(
    `/kit/install?redirect=${encodeURIComponent(kitRedirect)}`,
  );
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("Location")!);
  const state = authorize.searchParams.get("state")!;
  const oauthCookie = cookiesFrom(start).t2k_oauth!;
  const code = fake.issueCode();
  const cb = await call(
    `/kit/callback?code=${code}&state=${encodeURIComponent(state)}`,
    { cookie: `t2k_oauth=${oauthCookie}` },
  );
  expect(cb.status).toBe(302);
  const session = cookiesFrom(cb).t2k_session;
  expect(session).toBeTruthy();
  return {
    cookie: `t2k_session=${session}`,
    location: cb.headers.get("Location")!,
  };
}

export async function createConnection(
  cookie: string,
  name = "Signup form",
): Promise<{ id: string; secret: string; url: string }> {
  const res = await call("/api/connections", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name }),
    headers: { "Content-Type": "application/json" },
  });
  expect(res.status).toBe(201);
  const j = (await res.json()) as {
    id: string;
    signing_secret: string;
    webhook_url: string;
  };
  return { id: j.id, secret: j.signing_secret, url: j.webhook_url };
}

export async function saveMapping(
  cookie: string,
  connectionId: string,
  mapping: Record<string, unknown>,
): Promise<Response> {
  return call(`/api/connections/${connectionId}/mapping`, {
    method: "PUT",
    cookie,
    body: JSON.stringify(mapping),
    headers: { "Content-Type": "application/json" },
  });
}

/** Tally signing, implemented here with WebCrypto, independently of the app's verifier. */
export async function tallySign(secret: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)),
  );
  return btoa(String.fromCharCode(...sig));
}

export async function deliver(
  connectionId: string,
  secret: string | null,
  raw: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Tally Webhooks",
    ...extraHeaders,
  };
  if (secret) headers["Tally-Signature"] = await tallySign(secret, raw);
  return call(`/hooks/tally/${connectionId}`, {
    method: "POST",
    body: raw,
    headers,
  });
}

// ----------------------------------------------------------------- payloads

type TallyBody = typeof tallyFixture.body;

/** Keys from the documented example payload. */
export const K = {
  email: "question_w4Q4Xn",
  text: "question_3EKz4n",
  number: "question_nr5yNw",
  phone: "question_3jZaa3",
  multipleChoice: "question_3qL4Gm",
  checkboxes: "question_wQ1K7w",
  dropdown: "question_n9BqQm",
  multiSelect: "question_meMqem",
  hidden: "question_mVGEg3_8b5711e3-f6a2-4e25-9e68-5d730598c681",
  rating: "question_m6L8kw",
  fileUpload: "question_nW2ONw",
} as const;

export const OPT = {
  swimming: "cb33303b-4e9d-4bb3-8b51-f16acbf573fe",
  skiing: "b42d4e8c-bdb6-4c82-b749-906706c251ff",
  soccer: "9bbb6bd7-1e3b-4e48-b4b9-a221d5aad87e",
  golf: "f75280b0-4311-42dd-8542-e76b54b2ad15",
  surf: "00a9c1c2-ff96-43d1-8d68-2e109f689680",
  hard: "6010d529-62a5-484d-bb03-dcbcbfc76f0b",
  inProgress: "e7bfbbc6-c2e6-4821-8670-72ed1cb31cd5",
} as const;

export interface SubmissionOpts {
  submissionId?: string;
  email?: string | null;
  text?: string;
  number?: number;
  createdAt?: string;
  eventId?: string;
  checkboxes?: string[];
  hidden?: string;
  /** Extra mutation of the body. */
  edit?: (b: TallyBody) => void;
}

let counter = 0;
export function submission(opts: SubmissionOpts = {}): string {
  const b = structuredClone(tallyFixture.body);
  b.eventId = opts.eventId ?? crypto.randomUUID();
  b.data.submissionId = b.data.responseId =
    opts.submissionId ?? `sub${++counter}x${Math.floor(Math.random() * 1e6)}`;
  if (opts.createdAt) b.data.createdAt = opts.createdAt;
  for (const f of b.data.fields as Array<{ key: string; value: unknown }>) {
    if (f.key === K.email)
      f.value = opts.email === undefined ? "alice@example.com" : opts.email;
    if (f.key === K.text && opts.text !== undefined) f.value = opts.text;
    if (f.key === K.number && opts.number !== undefined) f.value = opts.number;
    if (f.key === K.checkboxes && opts.checkboxes) f.value = opts.checkboxes;
    if (f.key === K.hidden && opts.hidden !== undefined) f.value = opts.hidden;
  }
  opts.edit?.(b);
  return JSON.stringify(b);
}

// ----------------------------------------------------------------- processing

export function stub(accountId: number) {
  return env.ACCOUNT_DO.get(env.ACCOUNT_DO.idFromName(String(accountId)));
}

/**
 * Runs the account's alarm until nothing is due right now (or it stops making
 * progress, e.g. while paused by a 429). Time does not move unless the test
 * moves it.
 */
export async function drain(
  accountId: number,
  maxRounds = 30,
): Promise<number> {
  let rounds = 0;
  let last = "";
  for (; rounds < maxRounds; rounds++) {
    const snap = await snapshot(accountId);
    if (snap === last) break;
    last = snap;
    const ran = await runDurableObjectAlarm(stub(accountId));
    if (!ran) break;
  }
  return rounds;
}

async function snapshot(accountId: number): Promise<string> {
  const r = await env.DB.prepare(
    "SELECT connection_id, submission_id, status, attempts, next_attempt_at FROM inbox WHERE account_id = ? ORDER BY 1, 2",
  )
    .bind(accountId)
    .all();
  return JSON.stringify(r.results);
}

export interface InboxRow {
  status: string;
  park_reason: string | null;
  outcome: string | null;
  attempts: number;
  next_attempt_at: number;
  kit_subscriber_id: number | null;
  content_version: number;
  last_error_class: string | null;
}

export async function row(
  connectionId: string,
  submissionId: string,
): Promise<InboxRow | null> {
  return env.DB.prepare(
    "SELECT * FROM inbox WHERE connection_id = ? AND submission_id = ?",
  )
    .bind(connectionId, submissionId)
    .first<InboxRow>();
}

export async function rows(accountId: number): Promise<InboxRow[]> {
  return (
    (
      await env.DB.prepare(
        "SELECT * FROM inbox WHERE account_id = ? ORDER BY received_at",
      )
        .bind(accountId)
        .all<InboxRow>()
    ).results ?? []
  );
}

export async function accountStatus(accountId: number): Promise<string | null> {
  return (
    (
      await env.DB.prepare("SELECT status FROM accounts WHERE id = ?")
        .bind(accountId)
        .first<{ status: string }>()
    )?.status ?? null
  );
}

/** A ready account: installed, one connection, a mapping covering every Kit target. */
export async function setupMapped(
  opts: {
    fake?: FakeKit;
    mapping?: (ids: Seeds) => Record<string, unknown>;
  } = {},
) {
  const fake = opts.fake ?? newFakeKit();
  const seeds = seed(fake);
  const { cookie } = await install(fake);
  const conn = await createConnection(cookie);
  const mapping = opts.mapping ? opts.mapping(seeds) : defaultMapping(seeds);
  const res = await saveMapping(cookie, conn.id, mapping);
  expect(res.status, await res.clone().text()).toBe(200);
  return { fake, cookie, conn, seeds, accountId: fake.accountId };
}

export interface Seeds {
  tagSwimming: number;
  tagSkiing: number;
  tagNewsletter: number;
  tagHard: number;
  sequence: number;
  form: number;
}

export function seed(fake: FakeKit): Seeds {
  fake.addField("bio", "Bio");
  fake.addField("score", "Score");
  fake.addField("phone", "Phone");
  return {
    tagSwimming: fake.addTag("swimming"),
    tagSkiing: fake.addTag("skiing"),
    tagNewsletter: fake.addTag("newsletter"),
    tagHard: fake.addTag("hard"),
    sequence: fake.addSequence("welcome"),
    form: fake.addForm("signup"),
  };
}

export function defaultMapping(s: Seeds): Record<string, unknown> {
  return {
    emailFieldKey: K.email,
    firstNameFieldKey: K.text,
    fields: [
      { sourceKey: K.text, kitFieldKey: "bio" },
      { sourceKey: K.number, kitFieldKey: "score" },
      { sourceKey: K.phone, kitFieldKey: "phone" },
    ],
    optionTags: [
      { sourceKey: K.checkboxes, optionId: OPT.swimming, tagId: s.tagSwimming },
      { sourceKey: K.checkboxes, optionId: OPT.skiing, tagId: s.tagSkiing },
    ],
    hiddenRules: [
      { sourceKey: K.hidden, equals: "newsletter", tagId: s.tagNewsletter },
    ],
    alwaysTagIds: [],
    sequenceId: s.sequence,
    formId: s.form,
    consentFieldKey: null,
    optIn: "active",
  };
}
