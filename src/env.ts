import type { AccountDO } from "./do/account";

/**
 * Bindings, variables and secrets. Secrets are set with `wrangler secret put`
 * and never live in this repository.
 */
export interface Env {
  DB: D1Database;
  ACCOUNT_DO: DurableObjectNamespace<AccountDO>;

  /** Public origin of this Worker, e.g. https://tally-to-kit.example.workers.dev (no trailing slash). */
  PUBLIC_URL: string;
  /** Kit API origin. https://api.kit.com in production; configurable so tests and staging can point elsewhere. */
  KIT_API_BASE: string;
  /** Per-request timeout for Kit calls, in ms. Plan: 15 s. */
  KIT_TIMEOUT_MS?: string;
  /** "1" enables the staging-only test hooks under /api/test. Never set in production. */
  TEST_HOOKS?: string;

  // Secrets
  KIT_CLIENT_ID: string;
  KIT_CLIENT_SECRET: string;
  /** Base64 of 32 random bytes. Add TOKEN_KEK_V2 and set TOKEN_KEK_CURRENT=2 to rotate. */
  TOKEN_KEK_V1: string;
  TOKEN_KEK_V2?: string;
  TOKEN_KEK_CURRENT?: string;
  /** HMAC key for session and OAuth state cookies. */
  SESSION_SECRET: string;
  /** HMAC key for hashing email addresses (logs and the ordering watermark). */
  EMAIL_PEPPER: string;
  /** Bearer token for the staging test hooks. */
  CI_RUN_TOKEN?: string;
}
