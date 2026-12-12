/**
 * Drives the real Worker the way Kit, Tally and a creator would: through its
 * HTTP routes, D1, the token Durable Object, the queue consumer and the fake
 * Kit. The queue is a recorder, so each test decides when the consumer runs
 * and can read every ack and retry it made.
 */
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import worker from "../../src/index";
import type { Env, Job } from "../../src/env";
import { FakeKit } from "./fake-kit";
import { network } from "./network";
import { K, OPT, tallySign } from "./payloads";

export const ORIGIN = "https://t2k.test";

/** The queue binding: records what the Worker sends; can be told to fail. */
export const queue = {
  sent: [] as Job[],
  /** The delay asked for with each sent message, in the same order. */
  delays: [] as Array<number | undefined>,
  failures: 0,
  async send(body: Job, options?: QueueSendOptions) {
    if (this.failures > 0) {
      this.failures--;
      throw new Error("queue unavailable");
    }
    this.sent.push(body);
    this.delays.push(options?.delaySeconds);
  },
  async sendBatch(messages: Iterable<MessageSendRequest<Job>>) {
    for (const m of messages) await this.send(m.body, m);
  },
};

export const testEnv = { ...env, QUEUE: queue } as unknown as Env;

export function newFakeKit(
  opts: ConstructorParameters<typeof FakeKit>[0] = {},
): FakeKit {
  const fake = new FakeKit(opts);
  network.use(...fake.handlers());
  return fake;
}

export async function call(
  path: string,
  init: RequestInit & { cookie?: string } = {},
  workerEnv: Env = testEnv,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.method && init.method !== "GET" && !headers.has("Origin"))
    headers.set("Origin", ORIGIN);
  const request = new Request(`${ORIGIN}${path}`, {
    ...init,
    headers,
    redirect: "manual",
  });
  return worker.fetch(request, workerEnv, createExecutionContext());
}

export function cookiesFrom(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of res.headers.getSetCookie()) {
    const [pair = ""] = c.split(";");
    const [name = "", ...value] = pair.split("=");
    out[name.trim()] = value.join("=");
  }
  return out;
}

/** Full install through Kit's flow: /kit/install -> authorize -> /kit/callback. */
export async function install(
  fake: FakeKit,
  kitRedirect = "https://app.kit.com/apps/123?success=true",
): Promise<{ cookie: string; location: string }> {
  const start = await call(
    `/kit/install?redirect=${encodeURIComponent(kitRedirect)}`,
  );
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get("Location")!).searchParams.get(
    "state",
  );
  const oauth = cookiesFrom(start).oauth;
  const cb = await call(
    `/kit/callback?code=${fake.issueCode()}&state=${state}`,
    { cookie: `oauth=${oauth}` },
  );
  expect(cb.status).toBe(302);
  const session = cookiesFrom(cb).session;
  expect(session).toBeTruthy();
  return {
    cookie: `session=${session}`,
    location: cb.headers.get("Location")!,
  };
}

const json = (body: unknown, cookie: string) => ({
  cookie,
  body: JSON.stringify(body),
  headers: { "Content-Type": "application/json" },
});

export async function createConnection(cookie: string) {
  const res = await call("/api/connections", {
    method: "POST",
    ...json({ name: "Signup form" }, cookie),
  });
  expect(res.status).toBe(201);
  const body = await res.json<{ id: string; signing_secret: string }>();
  return { id: body.id, secret: body.signing_secret };
}

export function saveMapping(cookie: string, id: string, mapping: unknown) {
  return call(`/api/connections/${id}/mapping`, {
    method: "PUT",
    ...json(mapping, cookie),
  });
}

/** POSTs a Tally delivery; `secret: null` sends no signature. */
export async function deliver(
  connectionId: string,
  secret: string | null,
  raw: string,
  workerEnv: Env = testEnv,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (secret) headers["Tally-Signature"] = await tallySign(secret, raw);
  return call(
    `/hooks/tally/${connectionId}`,
    { method: "POST", body: raw, headers },
    workerEnv,
  );
}

// ----------------------------------------------------------------- the queue

export interface Run {
  /** Ids (m0, m1, ...) of the messages the consumer acked, one by one or all at once. */
  acked: string[];
  /** Messages the consumer asked to see again, with the delay it asked for. */
  retried: Array<{ job: Job; delaySeconds: number | undefined }>;
}

type Outcome = { retry: boolean; delaySeconds?: number };

/**
 * Runs the queue consumer once on `jobs`, as delivery number `attempts`.
 * The batch follows Cloudflare's rules: the first ack() or retry() on a
 * message wins and beats ackAll()/retryAll(); a message with no call is acked.
 * (The test library's own batch does not record retry delays.)
 */
export async function runQueue(
  jobs: Job[],
  attempts = 1,
  queueName = "tally-to-kit",
): Promise<Run> {
  const own = new Map<string, Outcome>();
  let all: Outcome | undefined;
  const messages = jobs.map((body, i) => {
    const id = `m${i}`;
    const set = (o: Outcome) => own.has(id) || own.set(id, o);
    return {
      id,
      timestamp: new Date(),
      attempts,
      body,
      ack: () => set({ retry: false }),
      retry: (o?: QueueRetryOptions) => set({ retry: true, ...o }),
    };
  });
  const batch = {
    queue: queueName,
    messages,
    ackAll: () => (all ??= { retry: false }),
    retryAll: (o?: QueueRetryOptions) => (all ??= { retry: true, ...o }),
  };
  await worker.queue(batch as unknown as MessageBatch<Job>, testEnv);
  const outcome = (id: string) => own.get(id) ?? all ?? { retry: false };
  return {
    acked: messages.filter((m) => !outcome(m.id).retry).map((m) => m.id),
    retried: messages
      .filter((m) => outcome(m.id).retry)
      .map((m) => ({ job: m.body, delaySeconds: outcome(m.id).delaySeconds })),
  };
}

/** Runs the consumer on everything the Worker queued so far. */
export function drain(): Promise<Run> {
  queue.delays = [];
  return runQueue(queue.sent.splice(0));
}

/** Like Cloudflare Queues: keeps redelivering retried messages, up to `maxRetries`. */
export async function drainWithRetries(maxRetries = 10): Promise<Run[]> {
  const runs = [await drain()];
  for (let attempt = 2; attempt <= maxRetries + 1; attempt++) {
    const retried = runs.at(-1)!.retried.map((r) => r.job);
    if (!retried.length) break;
    runs.push(await runQueue(retried, attempt));
  }
  return runs;
}

// ----------------------------------------------------------------- reading state

export interface SubmissionRow {
  status: string;
  reason: string | null;
  payload_enc: string | null;
}

export function row(connectionId: string, submissionId: string) {
  return env.DB.prepare(
    "SELECT * FROM submissions WHERE connection_id = ? AND submission_id = ?",
  )
    .bind(connectionId, submissionId)
    .first<SubmissionRow>();
}

export async function rows(connectionId: string): Promise<SubmissionRow[]> {
  const res = await env.DB.prepare(
    "SELECT * FROM submissions WHERE connection_id = ? ORDER BY received_at, submission_id",
  )
    .bind(connectionId)
    .all<SubmissionRow>();
  return res.results;
}

export async function accountStatus(accountId: number) {
  const res = await env.DB.prepare("SELECT status FROM accounts WHERE id = ?")
    .bind(accountId)
    .first<{ status: string }>();
  return res?.status ?? null;
}

export function tokens(accountId: number) {
  return env.KIT_TOKENS.get(env.KIT_TOKENS.idFromName(String(accountId)));
}

// ----------------------------------------------------------------- a ready account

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

export function defaultMapping(s: Seeds) {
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
    alwaysTagId: null,
    sequenceId: s.sequence,
    formId: s.form,
    consentFieldKey: null,
  };
}

/** Installed, one Tally form connected, a mapping that uses every Kit target. */
export async function setupMapped(
  opts: { fake?: FakeKit; mapping?: (s: Seeds) => unknown } = {},
) {
  const fake = opts.fake ?? newFakeKit();
  const seeds = seed(fake);
  const { cookie } = await install(fake);
  const conn = await createConnection(cookie);
  const mapping = (opts.mapping ?? defaultMapping)(seeds);
  const res = await saveMapping(cookie, conn.id, mapping);
  expect(res.status, await res.clone().text()).toBe(200);
  return { fake, cookie, conn, seeds, accountId: fake.accountId };
}
