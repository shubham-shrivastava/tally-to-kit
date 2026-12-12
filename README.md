# Tally to Kit

Every Tally form submission becomes a Kit subscriber, with the tags, custom fields, sequence and form the creator mapped, **exactly once**. That holds even when Tally retries, Kit rate-limits, Kit is down for hours, a token expires mid-run, or the creator deletes a mapped tag.

It is a Kit App Store app (OAuth) running on one Cloudflare Worker.

## How it works

```
Tally ──POST──> /hooks/tally/:connectionId ──> D1 inbox row (encrypted) ──> 200 to Tally
                                                     │
                       one Durable Object per Kit account (alarm)
                       tokens · single-flight refresh · rate budget · 429 pause
                                                     │
                                                     v
                         Kit API v4: upsert, fields, tags, sequence, form
```

- **The D1 inbox row is the source of truth.** It is written before Tally gets its 2xx, deduped on `(connection, submissionId)`. A resend with the same answers is a no-op; different answers are an edit and are applied again.
- **One Durable Object per Kit account** is the only code that touches that account's tokens. Kit refresh tokens are single-use, so refreshes are single-flight: every caller awaits the same refresh. It also keeps a budget of 500 requests per 60 s (Kit allows 600) and, on a 429 (Kit sends no `Retry-After`), stops the whole account for 60 s, then 2 m, 4 m, up to 15 m.
- **Rows are processed in the object's alarm**, oldest first, under a lease, so two processors never take the same row and two submissions from one person never interleave. An older submission that arrives late adds its tags but never overwrites newer field values.
- **Failures are classified, never guessed at.** 5xx and timeouts back off (30 s, 2 m, 10 m, 1 h, 6 h, then every 12 h, for up to 72 h). A deleted tag, field, sequence or form parks the row and flags the mapping on the settings page. A revoked install or a lapsed plan parks every row until the creator is back. Nothing is dropped.
- **A 1-minute cron** picks up any row whose alarm was lost, re-checks lapsed plans every 6 h, and deletes stored payloads 7 days after delivery.
- Tokens, signing secrets and payloads are encrypted with AES-256-GCM (Web Crypto). Logs hold ids and status codes only.

Source: `src/index.ts` (routes), `src/do/` (the account object and row processing), `src/core/` (Kit client, mapping, retry rules, crypto), `src/sources/tally/` (signature and payload parsing).

## How reliability is tested

`npm test` runs every test inside the Workers runtime (`@cloudflare/vitest-plugin`, Miniflare) against the real routes, D1 and the Durable Object. Outbound HTTP goes to a **stateful fake Kit** (`tests/helpers/fake-kit.ts`, served with MSW) written from Kit's docs, sharing no code with the app. It rotates single-use refresh tokens, enforces 600 requests per minute, and can inject any fault. Time is a virtual clock, so a 72-hour retry schedule runs in milliseconds.

| Layer           | Where             | What                                                                                                               |
| --------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| Unit            | `tests/unit/`     | mapping, Tally parsing, signatures against vectors computed outside the app, retry schedule, crypto, log redaction |
| Contract        | `tests/contract/` | the app replays Kit's documented responses (`tests/fixtures/`); the fake Kit is held to the same shapes            |
| Fault injection | `tests/faults/`   | the 21 faults below, end to end                                                                                    |
| Live            | `tests/live/`     | one signed submission through staging, read back from Kit with a separate API key; probes                          |
| End to end      | `tests/e2e/`      | Playwright fills the real Tally form; the result is checked in Kit                                                 |

The fixtures are built from the examples in Kit's and Tally's docs and are marked **synthetic until recorded live**. Where Kit's docs contradict themselves, the code handles both outcomes and the tests run both (for example, an unknown custom field is a `warnings` entry in one place and a 422 in another).

### Fault list

| #   | Fault                                                         | Expected                                                                   | Test                |
| --- | ------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------- |
| F1  | Same delivery 3 times, 2 in parallel                          | 1 row, 1 Kit write per step                                                | `faults/delivery`   |
| F2  | Same submission, new answers (an edit)                        | fields re-applied, tags not doubled; an edit during processing is not lost | `faults/delivery`   |
| F3  | Two submissions from one person, newest first                 | newest fields win, tags from both                                          | `faults/mapping`    |
| F4  | Every Kit call 429 for 3 minutes                              | no call during each pause, 60 s then 2 m, all rows done, none failed       | `faults/kit-errors` |
| F5  | Kit 500/503 for 20 minutes                                    | retried on schedule, done after recovery; failed after 72 h                | `faults/kit-errors` |
| F6  | Timeout after Kit applied the write                           | retry is a no-op                                                           | `faults/kit-errors` |
| F7  | Token expires with 5 rows in flight                           | exactly 1 refresh, all done                                                | `faults/tokens`     |
| -   | Many callers refresh at once; a late 401 for a replaced token | exactly 1 refresh                                                          | `faults/tokens`     |
| F8  | Refresh response lost after rotation                          | account needs re-auth, rows parked, done after re-auth                     | `faults/tokens`     |
| F9  | Creator uninstalled in Kit (tokens revoked)                   | parked, shown in the API and `/status.json`, done after re-install         | `faults/tokens`     |
| F10 | Plan lapsed (401 even with a fresh token)                     | parked, re-checked every 6 h, done when the plan is back                   | `faults/tokens`     |
| F11 | Not JSON, no data, no email, 2 MB body                        | 400 / 400 / failed without a Kit call / 413                                | `faults/delivery`   |
| F12 | Bad or missing signature                                      | 401, nothing stored                                                        | `faults/delivery`   |
| F13 | Mapped tag deleted                                            | parked, mapping flagged; done after remap or Retry                         | `faults/mapping`    |
| F14 | Mapped custom field deleted                                   | parked, never green (both documented Kit answers)                          | `faults/mapping`    |
| F15 | Sequence disabled, form archived                              | parked                                                                     | `faults/mapping`    |
| F16 | Kit webhook duplicate, stale timestamp                        | deduped on event id; stale rejected                                        | `faults/mapping`    |
| F17 | Alarm lost after the insert                                   | cron picks the row up within 2 minutes                                     | `faults/delivery`   |
| F18 | Processors race for one row; one crashes                      | one lease wins; an expired lease is taken over                             | `faults/kit-errors` |
| F19 | D1 write fails on receive                                     | 500 so Tally retries, nothing half-written                                 | `faults/delivery`   |
| F20 | Bulk tag call with a deleted tag (200 + `failures`)           | parked, not green                                                          | `faults/mapping`    |
| F21 | More than 10 mapped fields                                    | written in synchronous chunks of 10, readable at once                      | `faults/mapping`    |

### Probes

Behaviour Kit's or Tally's docs leave open is marked `TODO(probe ...)` in the code and listed in `tests/live/probes.live.test.ts`. P1, P2, P3 and P10 run with the observer API key; the rest need the installed app, the real Tally form or a lapsed plan. The first green end-to-end run also settles T1 (Tally signs the raw body) and T4 (no bot check on headless submits).

## Run it locally

```sh
npm ci
npm run verify      # lint, format check, typecheck, tests, redaction check, wrangler dry-run
npm test            # tests only
npm run test:live   # live suite; skipped without credentials
npm run test:e2e    # Playwright; skipped without credentials
```

## Set up

Replace `<subdomain>` with your workers.dev subdomain.

1. **Cloudflare.** `npx wrangler login`, then `npx wrangler d1 create tally-to-kit` and `npx wrangler d1 create tally-to-kit-staging`. Put the two database ids and your subdomain into `wrangler.jsonc`. Apply the schema with `npx wrangler d1 migrations apply DB --remote` (add `--env staging` for staging).
2. **Kit app.** Kit > Automate > Apps > Build > New app. On the Authentication tab: API access on, Secure application on,
   - Authorization URL: `https://tally-to-kit.<subdomain>.workers.dev/kit/install`
   - Redirect URI: `https://tally-to-kit.<subdomain>.workers.dev/kit/callback`
   - App settings URL: `https://tally-to-kit.<subdomain>.workers.dev/settings`; Privacy policy URL: `.../privacy`

   There are no scopes to choose (Kit's only scope is `public`). Make a second app for staging with the `tally-to-kit-staging` host.

3. **Secrets** (per Worker; add `--env staging` for staging): `npx wrangler secret put <NAME>` for
   - `KIT_CLIENT_ID`, `KIT_CLIENT_SECRET`: from the Kit app
   - `TOKEN_KEK`: `openssl rand -base64 32`
   - `SESSION_SECRET`, `EMAIL_PEPPER`: `openssl rand -hex 32` each
   - staging only: `CI_RUN_TOKEN`: `openssl rand -hex 32`
4. **Deploy**: `npx wrangler deploy` and `npx wrangler deploy --env staging`. Install the app from Kit (Build tab > Preview > Install).
5. **Tally.** On the settings page, add a form; paste the webhook URL and signing secret it shows into Tally > Integrations > Webhooks. Send one test submission, then map its fields.
6. **Nightly run (GitHub).** Create an environment `live` with yourself as required reviewer. Environment secrets: `CI_RUN_TOKEN`, `KIT_OBSERVER_API_KEY` (a separate Kit V4 API key), `T2K_CONNECTION_SECRET`, `T2K_TEST_EMAIL` (a real mailbox for plus-addressed test subscribers). Environment variables: `STAGING_URL`, `TALLY_FORM_URL`, `T2K_CONNECTION_ID`, `T2K_EXPECT_TAG`, optionally `T2K_PROBE_SEQUENCE_ID`.

## Licence

MIT. See `LICENSE`.
