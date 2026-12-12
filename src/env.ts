import type { KitTokens } from "./tokens";

/** A queue message: which submission to deliver to Kit. */
export interface Job {
  connectionId: string;
  submissionId: string;
}

/** Bindings from wrangler.jsonc and secrets set with `wrangler secret put`. */
export interface Env {
  DB: D1Database;
  QUEUE: Queue<Job>;
  KIT_TOKENS: DurableObjectNamespace<KitTokens>;

  KIT_CLIENT_ID: string;
  KIT_CLIENT_SECRET: string;
  /** Base64 of 32 random bytes: the AES-256-GCM key for tokens, signing secrets and stored submissions. */
  TOKEN_KEK: string;
  /** Signs the session and OAuth state cookies. */
  SESSION_SECRET: string;
}
