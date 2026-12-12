# Tally to Kit

Every Tally form submission becomes a Kit subscriber, with the custom fields, tags, sequence and form the creator mapped. Tally retries, Kit outages, rate limits, expired tokens and deleted tags never lose a submission and never write it twice.

It is a Kit app (OAuth, built for the Kit App Store) running on one Cloudflare Worker, on the Workers Free plan.

Architecture overview: [ARCHITECTURE.pdf](ARCHITECTURE.pdf)

## How it works

```mermaid
flowchart LR
  Tally -- "signed webhook" --> Worker
  Creator -- "sign in, settings page" --> Worker
  Worker -- "save, encrypted" --> DB[("D1")]
  Worker -- "job: which submission" --> Queue[["Queue<br/>tally-to-kit"]]
  Queue --> Consumer["Queue consumer"]
  Consumer -- "read submission and mapping,<br/>write the result" --> DB
  Consumer -- "ask for an access token" --> Tokens["KitTokens<br/>Durable Object"]
  Tokens -- "refresh, one at a time" --> Kit["Kit API"]
  Consumer -- "subscriber, fields, tags,<br/>sequence, form" --> Kit
  Queue -- "after 10 retries" --> Failed[["Queue<br/>tally-to-kit-failed"]]
  Failed -- "mark failed" --> DB
```

The pieces, in plain words:

- **The Worker** is one small web server. It answers Tally, Kit's sign-in, and the creator's settings page.
- **D1** is the database. It holds the accounts, the connected Tally forms with their mappings, and one row per submission with its status: `pending`, `done`, `parked` (waiting for the creator) or `failed`.
- **The queue** (Cloudflare Queues) holds "deliver submission X" jobs. It does the waiting and retrying for us.
- **The KitTokens Durable Object** holds each Kit account's tokens, encrypted. There is exactly one per account, which is how a token refresh never runs twice at once.

### Install

1. The creator installs the app in Kit. Kit opens `/kit/install`, which sends them to Kit's consent screen.
2. Kit sends them back to `/kit/callback` with a code. The Worker swaps the code for an access token and a refresh token, asks Kit which account it is, saves the account in D1 and the tokens in that account's Durable Object.
3. The creator lands on the settings page, signed in for 12 hours.
4. They add a Tally form. The page shows a webhook URL and a signing secret, which they paste into Tally (Integrations > Webhooks). They send one test submission, reload, and map its questions to Kit fields, tags, a sequence or a form.

### A submission, from Tally to Kit

1. Tally posts the submission to `/hooks/tally/<form id>`, signed with the secret.
2. The Worker checks the signature. It saves the submission in D1, encrypted, then puts a job on the queue and answers Tally 200. All of that takes milliseconds.
3. If Tally sends the same submission again with the same answers, it is a duplicate and is ignored. With new answers it is an edit, and is saved and delivered again.
4. The queue consumer picks up the job, reads the submission and the mapping, and works out what to write.
5. It asks the account's Durable Object for an access token, then calls Kit: create or find the subscriber by email, write custom fields (10 per call; with more, Kit would write them later instead of at once), add tags, add to the sequence, add to the form. Every one of these is safe to repeat. A mapping can have up to 30 custom fields, which keeps a batch inside the Free plan's 50 calls.
6. The row is marked `done` and the answers are deleted.

### When something goes wrong

| What goes wrong                                                                            | What happens                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The signature is wrong or missing                                                          | 401. Nothing is saved.                                                                                                                                                                                                 |
| D1 or the queue is down when Tally calls                                                   | 500, so Tally sends it again later. A resend of a submission that is saved but not delivered is queued again.                                                                                                          |
| Kit answers 429 (too many requests)                                                        | The consumer stops calling Kit and the rest of the batch is queued again, 60 seconds later. Kit sends no wait time, and its docs say a minute resets the limit. A 429 does not count as one of a submission's retries. |
| Kit answers 5xx, times out, or does not answer                                             | That submission is retried after 1 minute, then 2, 4, 8 and so on, capped at 4 hours. After 10 retries (about 12 hours) it is marked `failed`.                                                                         |
| The access token has expired                                                               | One refresh, then the call is repeated. The Durable Object holds other callers while it refreshes, because Kit refresh tokens work only once.                                                                          |
| Kit refuses the refresh (the app was uninstalled, or a refresh answer was lost on the way) | The account is marked `needs_reauth` and its submissions are parked. When the creator signs in again, they are sent again.                                                                                             |
| Kit refuses even a fresh token (for example a lapsed plan)                                 | The account is marked `no_access` and its submissions are parked. When the plan is back and the creator signs in again, they are sent again.                                                                           |
| A mapped tag, custom field, sequence or form was deleted, disabled or archived in Kit      | The submission is parked with Kit's reason. Saving the mapping again sends the form's parked submissions again; the Retry button sends one.                                                                            |
| The answers have no valid email                                                            | Marked `failed`. Nothing is sent to Kit.                                                                                                                                                                               |

The creator sees the 50 newest submissions, their status and reason on the settings page, with a Retry button on any that is not done. Once a day, any submission still `pending` after 24 hours (its queue job was lost, for example because the queue was down) is queued again.

### What is stored, where, and for how long

| What                                                                  | Where                                  | How long                                                                  |
| --------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| Kit access and refresh tokens (encrypted, AES-256-GCM)                | The account's KitTokens Durable Object | Replaced at each refresh or sign-in; deleted when Kit refuses the refresh |
| Kit account id, name and status                                       | D1 `accounts`                          | Kept                                                                      |
| Tally forms: name, signing secret (encrypted), mapping, question list | D1 `connections`                       | Kept                                                                      |
| A submission's answers (encrypted)                                    | D1 `submissions`                       | Until it is in Kit. Failed: 30 days. Parked: until the creator fixes it   |
| A submission's ids, status and reason                                 | D1 `submissions`                       | 30 days after it is done or failed (a daily clean-up deletes it)          |
| A queue job (ids and a hash of the answers, no answers)               | Cloudflare Queues                      | Until delivered; at most 24 hours on the Free plan                        |
| The creator's session                                                 | A signed cookie in their browser       | 12 hours                                                                  |
| Logs                                                                  | Workers logs                           | Ids, statuses and Kit's error text; never answers or tokens               |

### The code

| File              | What it does                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `src/index.ts`    | Routes, the queue consumers and the daily clean-up                                                          |
| `src/receive.ts`  | The Tally webhook: check, save, queue                                                                       |
| `src/deliver.ts`  | The queue consumer: one submission to Kit, and what each failure means                                      |
| `src/kit.ts`      | Kit API calls; sorts each failed answer into `retry`, `rate_limited`, `park`, `needs_reauth` or `no_access` |
| `src/tokens.ts`   | The KitTokens Durable Object: encrypted tokens and the one-at-a-time refresh                                |
| `src/mapping.ts`  | The mapping, and the pure function from a submission to a list of Kit writes                                |
| `src/tally.ts`    | Tally's signature check and payload shape                                                                   |
| `src/oauth.ts`    | Kit sign-in                                                                                                 |
| `src/settings.ts` | The settings page's API                                                                                     |
| `src/session.ts`  | Signed cookies                                                                                              |
| `src/crypto.ts`   | Encryption at rest with Web Crypto                                                                          |
| `public/`         | The settings page and the privacy page, served as static files                                              |

## How it is tested

`npm test` runs every test inside the Workers runtime (`@cloudflare/vitest-plugin`) against the real routes, D1, the Durable Object and the queue consumer. Outbound calls go to a fake Kit (`tests/helpers/fake-kit.ts`), written from Kit's docs and sharing no code with the app. It rotates single-use refresh tokens, enforces Kit's rate limit and can inject any fault. The queue is a recorder, so each test runs the consumer when it wants and reads every ack, retry and delay.

| Property                                                                                                                                                                                   | Tests                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Bad signature: 401, nothing saved                                                                                                                                                          | `tests/faults/receive.test.ts`, `tests/unit/tally.test.ts`                |
| Duplicates written once; edits delivered again, even mid-delivery                                                                                                                          | `tests/faults/receive.test.ts`                                            |
| D1 or queue down on receive: 500 and recovered on Tally's resend                                                                                                                           | `tests/faults/receive.test.ts`                                            |
| 429 stops the batch and re-queues it for 60 s without using retries; 5xx and lost answers back off; the failed queue marks only that version `failed`; a lost queue job is re-queued daily | `tests/faults/kit-errors.test.ts`, `tests/integration/happy-path.test.ts` |
| One refresh at a time, even with many callers; lost refresh, uninstall and lapsed plan park and recover                                                                                    | `tests/faults/tokens.test.ts`                                             |
| Tokens encrypted and bound to their account                                                                                                                                                | `tests/faults/tokens.test.ts`, `tests/unit/crypto.test.ts`                |
| Deleted or disabled tag, field, sequence or form parks; remap and Retry recover                                                                                                            | `tests/faults/mapping.test.ts`                                            |
| Kit's documented answers are read correctly                                                                                                                                                | `tests/contract/`                                                         |

The Kit fixtures in `tests/fixtures/kit/` are built from Kit's docs and marked synthetic until recorded live. `tests/live/` (a signed submission to the deployed Worker, read back from Kit with a separate API key, plus probes of behaviour Kit's docs leave open) and `tests/e2e/` (Playwright fills the real Tally form) run nightly against the one deployment.

## Run it locally

```sh
npm ci
npm run verify      # lint, format check, typecheck, tests, wrangler dry-run
npm test            # tests only
npm run test:live   # live suite; skipped without credentials
npm run test:e2e    # Playwright; skipped without credentials
```

## Set up

Replace `<subdomain>` with your workers.dev subdomain.

1. **Cloudflare.** `npx wrangler login`. Then `npx wrangler d1 create tally-to-kit` and put the database id it prints into `wrangler.jsonc`. Apply the schema with `npx wrangler d1 migrations apply DB --remote`. Create the two queues: `npx wrangler queues create tally-to-kit` and `npx wrangler queues create tally-to-kit-failed`.
2. **Deploy.** `npx wrangler deploy`. The Worker is now at `https://tally-to-kit.<subdomain>.workers.dev`.
3. **Kit app.** Kit > Automate > Apps > Build > New app. On the Authentication tab, turn on API access and Secure application, then set:
   - Authorization URL: `https://tally-to-kit.<subdomain>.workers.dev/kit/install`
   - Redirect URI: `https://tally-to-kit.<subdomain>.workers.dev/kit/callback`
   - App settings URL: `https://tally-to-kit.<subdomain>.workers.dev/`
   - Privacy policy URL: `https://tally-to-kit.<subdomain>.workers.dev/privacy`

   There are no scopes to choose (Kit's only scope is `public`).

4. **Secrets.** `npx wrangler secret put <NAME>` for each:
   - `KIT_CLIENT_ID` and `KIT_CLIENT_SECRET`: from the Kit app
   - `ENCRYPTION_KEY`: the output of `openssl rand -base64 32`
   - `SESSION_SECRET`: the output of `openssl rand -hex 32`
5. **Install.** In Kit, Build tab > Preview > Install.
6. **Tally.** On the settings page, add a form. Paste the webhook URL and signing secret it shows into Tally > Integrations > Webhooks. Send one test submission, reload the settings page, map the questions and save.
7. **Nightly run (optional, GitHub).** Create an environment `live` with yourself as required reviewer. Environment secrets: `KIT_OBSERVER_API_KEY` (a separate Kit V4 API key), `T2K_CONNECTION_SECRET`, `T2K_TEST_EMAIL` (a real mailbox for plus-addressed test subscribers). Environment variables: `T2K_URL` (the Worker URL), `TALLY_FORM_URL`, `T2K_CONNECTION_ID`, `T2K_EXPECT_TAG`, `T2K_EMAIL_KEY` (the form's email question key, as shown in the mapping, e.g. `question_01pGKA`), and optionally `T2K_PROBE_SEQUENCE_ID`.

## Licence

MIT. See `LICENSE`.
