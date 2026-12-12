import type { KitTokens } from "./tokens";

/** A queue message: which submission to deliver, and which version of its answers. */
export interface Job {
  connectionId: string;
  submissionId: string;
  contentHash: string;
}

export const KIT_API = "https://api.kit.com";

/** Bound into a stored submission's encryption, so it only decrypts for its own row. */
export const payloadContext = (
  job: Pick<Job, "connectionId" | "submissionId">,
) => `${job.connectionId}:${job.submissionId}`;

/** Bindings from wrangler.jsonc and secrets set with `wrangler secret put`. */
export interface Env {
  DB: D1Database;
  QUEUE: Queue<Job>;
  KIT_TOKENS: DurableObjectNamespace<KitTokens>;

  KIT_CLIENT_ID: string;
  KIT_CLIENT_SECRET: string;
  /** Base64 of 32 random bytes: the AES-256-GCM key for tokens, signing secrets and stored submissions. */
  ENCRYPTION_KEY: string;
  /** Signs the session and OAuth state cookies. */
  SESSION_SECRET: string;
}
