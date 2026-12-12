#!/usr/bin/env node
/**
 * Builds the synthetic fixtures under tests/fixtures/ from the examples in
 * Kit's and Tally's public docs (read 12 Dec 2026), plus signature vectors
 * computed here with node:crypto, outside the app's own code.
 *
 * Every file is marked "synthetic until recorded live". After the first live
 * session, scripts/record-fixtures (live suite) replaces them with sanitised
 * recordings of real responses, and a diff on re-record is a signal that an
 * upstream API changed.
 *
 * Example email addresses from Kit's docs (alice@convertkit.dev) are replaced
 * with addresses on example.com (RFC 2606) so the redaction check can forbid
 * every other email domain in the repo.
 *
 * Run: node scripts/build-synthetic-fixtures.mjs
 */
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KIT = "https://developers.kit.com/api-reference";
const BUILT = "2026-12-12";
const meta = (source, notes = "") => ({
  status: "synthetic until recorded live",
  source,
  built: BUILT,
  ...(notes ? { notes } : {}),
});

function write(rel, obj) {
  const p = join(root, "tests/fixtures", rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");
}

// ---------------------------------------------------------------- Kit OAuth
write("kit/oauth-token-authorization-code.json", {
  _meta: meta(
    `${KIT}/oauth-refresh-token-flow.md`,
    "Example response of step 5 (code exchange).",
  ),
  request: {
    method: "POST",
    path: "/v4/oauth/token",
    body: {
      client_id: "YOUR_CLIENT_ID",
      client_secret: "YOUR_CLIENT_SECRET",
      grant_type: "authorization_code",
      code: "abc123",
      redirect_uri: "https://oauth2.example.com/callback",
    },
  },
  response: {
    status: 200,
    body: {
      access_token: "YOUR_ACCESS_TOKEN_HERE",
      token_type: "Bearer",
      expires_in: 172800,
      refresh_token: "YOUR_REFRESH_TOKEN_HERE",
      scope: "public",
      created_at: 1710270147,
    },
  },
});
write("kit/oauth-token-refresh.json", {
  _meta: meta(
    `${KIT}/oauth-refresh-token-flow.md`,
    "Step 8. The page's code samples send the refresh token as `code`; the parameter list says `refresh_token`, which we use. Refresh tokens are single-use.",
  ),
  request: {
    method: "POST",
    path: "/v4/oauth/token",
    body: {
      client_id: "YOUR_CLIENT_ID",
      grant_type: "refresh_token",
      refresh_token: "abc123",
    },
  },
  response: {
    status: 200,
    body: {
      access_token: "YOUR_NEW_ACCESS_TOKEN",
      token_type: "Bearer",
      expires_in: 7200,
      refresh_token: "YOUR_NEW_REFRESH_TOKEN",
      scope: "public",
      created_at: 1710270147,
    },
  },
});
write("kit/oauth-token-invalid-grant.json", {
  _meta: meta(
    `${KIT}/oauth-refresh-token-flow.md`,
    "Kit documents that reusing a refresh token 'returns an invalid_grant error' but not the body. Shape here is RFC 6749 section 5.2. TODO(probe P9) record the real body.",
  ),
  response: {
    status: 400,
    body: {
      error: "invalid_grant",
      error_description:
        "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.",
    },
  },
});

// ---------------------------------------------------------------- Kit API
write("kit/account.json", {
  _meta: meta(
    `${KIT}/accounts/get-current-account.md`,
    "Email addresses moved to example.com.",
  ),
  request: { method: "GET", path: "/v4/account" },
  response: {
    status: 200,
    body: {
      user: { email: "test@example.com", id: 4 },
      account: {
        id: 4,
        name: "Kit Greetings",
        plan_type: "creator",
        primary_email_address: "test@example.com",
        created_at: "2023-02-17T11:43:55Z",
        timezone: {
          name: "America/New_York",
          friendly_name: "Eastern Time (US & Canada)",
          utc_offset: "-05:00",
        },
        sending_addresses: [
          {
            email_address: "joe4@example.com",
            from_name: "Joe",
            status: "pending",
            is_default: true,
            is_verified: false,
            is_dmarc_configured: false,
          },
        ],
        plan: {
          plan_type: "creator",
          interval: "month",
          subscriber_limit: 1000,
          on_trial: false,
          trial_lapse_date: null,
          renews_at: "2023-03-17T11:43:55Z",
          cancels_at: null,
        },
      },
    },
  },
});
write("kit/subscriber-create-201.json", {
  _meta: meta(
    `${KIT}/subscribers/create-a-subscriber.md`,
    "201 example. Email moved to example.com.",
  ),
  request: {
    method: "POST",
    path: "/v4/subscribers",
    body: {
      first_name: "Alice",
      email_address: "alice@example.com",
      state: "active",
      fields: {
        last_name: "Lamarr",
        birthday: "Feb 17",
        source: "landing page",
      },
    },
  },
  response: {
    status: 201,
    body: {
      subscriber: {
        id: 24,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        fields: {
          birthday: "Feb 17",
          last_name: "Lamarr",
          source: "landing page",
        },
      },
    },
  },
});
write("kit/subscriber-upsert-existing-200.json", {
  _meta: meta(
    `${KIT}/subscribers/create-a-subscriber.md`,
    "200 example (existing subscriber): the docs' example returns `fields: {}`. Whether fields are applied on this path is probe P2.",
  ),
  request: {
    method: "POST",
    path: "/v4/subscribers",
    body: { first_name: "Alice", email_address: "alice@example.com" },
  },
  response: {
    status: 200,
    body: {
      subscriber: {
        id: 26,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "inactive",
        created_at: "2023-02-17T11:43:55Z",
        fields: {},
      },
    },
  },
});
write("kit/subscriber-create-warnings.json", {
  _meta: meta(
    `${KIT}/subscribers/create-a-subscriber.md`,
    "Schema: unknown field keys are 'ignored and reported in the response warnings array'. The page's summary says the request 'returns an error' instead. Probe P1 settles it; both are handled as MappingBroken. Warning text is synthetic.",
  ),
  request: {
    method: "POST",
    path: "/v4/subscribers",
    body: { email_address: "alice@example.com", fields: { no_such_key: "x" } },
  },
  response: {
    status: 201,
    body: {
      subscriber: {
        id: 25,
        first_name: null,
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        fields: {},
      },
      warnings: ["Unknown custom field: no_such_key"],
    },
  },
});
write("kit/subscriber-create-422.json", {
  _meta: meta(
    `${KIT}/response-codes.md`,
    "422 'Bad data'. Error text is synthetic.",
  ),
  request: {
    method: "POST",
    path: "/v4/subscribers",
    body: { email_address: "not-an-email" },
  },
  response: { status: 422, body: { errors: ["Email address is invalid"] } },
});
write("kit/subscriber-update-200.json", {
  _meta: meta(
    `${KIT}/subscribers/update-a-subscriber.md`,
    "200 example. Email moved to example.com.",
  ),
  request: {
    method: "PUT",
    path: "/v4/subscribers/29",
    body: {
      first_name: "Alice",
      email_address: "alice@example.com",
      fields: {
        last_name: "Lamarr",
        birthday: "Feb 17",
        source: "landing page",
      },
    },
  },
  response: {
    status: 200,
    body: {
      subscriber: {
        id: 29,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        fields: {
          birthday: "Feb 17",
          last_name: "Lamarr",
          source: "landing page",
        },
      },
    },
  },
});
write("kit/tag-subscriber-201.json", {
  _meta: meta(`${KIT}/tags/tag-a-subscriber.md`, "201 'Tags the subscriber'."),
  request: { method: "POST", path: "/v4/tags/150/subscribers/66", body: {} },
  response: {
    status: 201,
    body: {
      subscriber: {
        id: 149,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        tagged_at: "2023-02-17T11:43:55Z",
        fields: {},
      },
    },
  },
});
write("kit/tag-subscriber-200.json", {
  _meta: meta(
    `${KIT}/tags/tag-a-subscriber.md`,
    "200 'when the subscriber already has the tag'.",
  ),
  request: { method: "POST", path: "/v4/tags/150/subscribers/66", body: {} },
  response: {
    status: 200,
    body: {
      subscriber: {
        id: 148,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        tagged_at: "2023-02-17T11:43:55Z",
        fields: {},
      },
    },
  },
});
write("kit/tag-subscriber-404.json", {
  _meta: meta(
    `${KIT}/tags/tag-a-subscriber.md`,
    "404 'when the provided id does not exist'.",
  ),
  request: { method: "POST", path: "/v4/tags/999/subscribers/66", body: {} },
  response: { status: 404, body: { errors: ["Not Found"] } },
});
write("kit/bulk-tag-failures-200.json", {
  _meta: meta(
    `${KIT}/tags/bulk-tag-subscribers.md`,
    "200 synchronous (<= 100 taggings) with a failures array. A deleted tag is not a 404 here.",
  ),
  request: {
    method: "POST",
    path: "/v4/bulk/tags/subscribers",
    body: {
      taggings: [
        { tag_id: 40, subscriber_id: 77 },
        { tag_id: 41, subscriber_id: 77 },
      ],
    },
  },
  response: {
    status: 200,
    body: {
      subscribers: [
        {
          id: 77,
          first_name: "Sub",
          email_address: "sub@example.com",
          created_at: "2023-02-17T11:43:55Z",
          tagged_at: "2023-02-17T11:43:55Z",
        },
      ],
      failures: [
        {
          errors: ["Subscriber does not exist"],
          tagging: { tag_id: 40, subscriber_id: null },
        },
        {
          errors: ["Tag does not exist"],
          tagging: { tag_id: null, subscriber_id: 77 },
        },
      ],
    },
  },
});
write("kit/sequence-add-201.json", {
  _meta: meta(
    `${KIT}/sequences/add-subscriber-to-sequence.md`,
    "201 'Adds the subscriber to the sequence'. 422 for an inactive sequence is documented only on the by-email variant: probe P10.",
  ),
  request: {
    method: "POST",
    path: "/v4/sequences/119/subscribers/71",
    body: {},
  },
  response: {
    status: 201,
    body: {
      subscriber: {
        id: 118,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        added_at: "2023-02-17T11:43:55Z",
        fields: {},
      },
    },
  },
});
write("kit/form-add-201.json", {
  _meta: meta(
    `${KIT}/forms/add-subscriber-to-form.md`,
    "201. `referrer` is required by the schema.",
  ),
  request: {
    method: "POST",
    path: "/v4/forms/36/subscribers/95",
    body: { referrer: "https://tally.so/r/VwbNEw" },
  },
  response: {
    status: 201,
    body: {
      subscriber: {
        id: 92,
        first_name: "Alice",
        email_address: "alice@example.com",
        state: "active",
        created_at: "2023-02-17T11:43:55Z",
        added_at: "2023-02-17T11:43:55Z",
        fields: {},
        referrer: "https://tally.so/r/VwbNEw",
        referrer_utm_parameters: {
          source: "",
          medium: "",
          campaign: "",
          term: "",
          content: "",
        },
      },
    },
  },
});
write("kit/form-add-422-archived.json", {
  _meta: meta(
    `${KIT}/forms/add-subscriber-to-form.md`,
    "Archived, deleted and restricted forms return 422 and create nothing (since 12 Oct 2026). 'Check for the 422 rather than matching the text.' Text is synthetic.",
  ),
  request: {
    method: "POST",
    path: "/v4/forms/36/subscribers/95",
    body: { referrer: "https://tally.so/r/VwbNEw" },
  },
  response: { status: 422, body: { errors: ["Form is archived"] } },
});
const pagination = (s, e) => ({
  has_previous_page: false,
  has_next_page: false,
  start_cursor: s,
  end_cursor: e,
  per_page: 500,
});
write("kit/list-tags.json", {
  _meta: meta(`${KIT}/tags/list-tags.md`),
  request: { method: "GET", path: "/v4/tags?per_page=1000" },
  response: {
    status: 200,
    body: {
      tags: [
        { id: 4, name: "Tag B", created_at: "2023-02-17T11:43:55Z" },
        { id: 3, name: "Tag A", created_at: "2023-02-17T11:43:55Z" },
      ],
      pagination: pagination("WzRd", "WzNd"),
    },
  },
});
write("kit/list-custom-fields.json", {
  _meta: meta(`${KIT}/custom-fields/list-custom-fields.md`),
  request: { method: "GET", path: "/v4/custom_fields?per_page=1000" },
  response: {
    status: 200,
    body: {
      custom_fields: [
        {
          id: 1,
          name: "ck_field_1_last_name",
          key: "last_name",
          label: "Last name",
        },
      ],
      pagination: pagination("WzFd", "WzFd"),
    },
  },
});
write("kit/list-sequences.json", {
  _meta: meta(`${KIT}/sequences/list-sequences.md`),
  request: { method: "GET", path: "/v4/sequences?per_page=1000" },
  response: {
    status: 200,
    body: {
      sequences: [
        {
          id: 1,
          name: "Evergreen sequence",
          hold: false,
          repeat: false,
          created_at: "2023-02-17T11:43:55Z",
          updated_at: "2023-02-17T11:43:55Z",
          email_address: null,
          email_template_id: null,
          email_count: 0,
          subscriber_count: 0,
          send_days: [
            "monday",
            "tuesday",
            "wednesday",
            "thursday",
            "friday",
            "saturday",
            "sunday",
          ],
          send_hour: 11,
          time_zone: "America/New_York",
          active: true,
          exclude_subscriber_sources: [],
        },
      ],
      pagination: pagination("WzFd", "WzFd"),
    },
  },
});
write("kit/list-forms.json", {
  _meta: meta(
    `${KIT}/forms/list-forms.md`,
    "Subdomain in embed URLs changed to example.com hosts.",
  ),
  request: { method: "GET", path: "/v4/forms?per_page=1000" },
  response: {
    status: 200,
    body: {
      forms: [
        {
          id: 17,
          name: "Sign up",
          created_at: "2023-02-17T11:43:55Z",
          type: "embed",
          format: null,
          embed_js: "https://forms.example.com/f049e3d9ab/index.js",
          embed_url: "https://forms.example.com/f049e3d9ab",
          archived: false,
          uid: "f049e3d9ab",
        },
        {
          id: 16,
          name: "Lead gen",
          created_at: "2023-02-17T11:43:55Z",
          type: "hosted",
          format: null,
          embed_js: "https://forms.example.com/ae7c1adaa1/index.js",
          embed_url: "https://forms.example.com/ae7c1adaa1",
          archived: false,
          uid: "ae7c1adaa1",
        },
      ],
      pagination: pagination("WzE3XQ==", "WzE2XQ=="),
    },
  },
});
write("kit/error-401-invalid-token.json", {
  _meta: meta(
    `${KIT}/tags/tag-a-subscriber.md`,
    "401 example body. The plan-lapse 401 body is not documented: TODO(probe P8).",
  ),
  response: { status: 401, body: { errors: ["The access token is invalid"] } },
});
write("kit/error-401-plan-lapsed.json", {
  _meta: meta(
    `${KIT}/response-codes.md`,
    "Kit: 401 when 'an account no longer has access to apps (due to their trial lapsing, being on a free account, failed account payment etc.)'. Message text is SYNTHETIC (probe P8); the app classifies by behaviour (401 even after a fresh token), not by this text.",
  ),
  response: {
    status: 401,
    body: { errors: ["This account does not have access to apps"] },
  },
});
write("kit/error-429.json", {
  _meta: meta(
    `${KIT}/rate-limits.md`,
    "'The response body is the plain text Retry later, not JSON. The response does not include a Retry-After header.'",
  ),
  response: {
    status: 429,
    headers: { "content-type": "text/plain" },
    text: "Retry later",
  },
});
write("kit/webhook-endpoint-create.json", {
  _meta: meta(
    "https://developers.kit.com/webhooks/getting-started.md",
    "secret is returned in plaintext only here. Value replaced with a synthetic one.",
  ),
  request: {
    method: "POST",
    path: "/v4/webhook_endpoints",
    body: { url: "https://example.com/kit/webhooks", events: ["tag.deleted"] },
  },
  response: {
    status: 201,
    body: {
      webhook_endpoint: {
        id: 42,
        name: "Webhook 1",
        url: "https://example.com/kit/webhooks",
        events: ["tag.deleted"],
        status: "active",
        source: "app",
        description: null,
        created_by_app: null,
        created_at: "2026-07-29T14:30:00Z",
        previous_secret_expires_at: null,
        secret: "synthetic-kit-endpoint-secret",
      },
    },
  },
});

// ---------------------------------------------------------------- Kit webhook delivery + signature vector
const kitSecret = "synthetic-kit-webhook-secret";
const kitT = 1765500000;
const kitBody = JSON.stringify({
  delivery_id: 123456,
  events: [
    {
      id: "9c2e1f3a-6b7d-4e8f-a1b2-c3d4e5f60718",
      type: "tag.deleted",
      created: "2026-07-29T14:32:10Z",
      data: {
        tag: { id: 42, name: "customer", created_at: "2026-05-01T08:15:00Z" },
      },
    },
  ],
});
const kitSig = createHmac("sha256", kitSecret)
  .update(`${kitT}.${kitBody}`)
  .digest("hex");
write("kit/webhook-delivery-tag-deleted.json", {
  _meta: meta(
    "https://developers.kit.com/webhooks/delivery-format.md",
    "Envelope from delivery-format.md, tag.deleted data from event-types.md. Signature computed by this script with node:crypto: HMAC-SHA256 of `{t}.{raw body}`, hex.",
  ),
  secret: kitSecret,
  t: kitT,
  rawBody: kitBody,
  signatureHeader: `t=${kitT},v1=${kitSig}`,
});

// ---------------------------------------------------------------- Tally
const tally = JSON.parse(
  readFileSync(join(root, "scripts/tally-help-example.json"), "utf8"),
);
const tallySecret = "synthetic-tally-signing-secret";
const tallyRaw = JSON.stringify(tally);
write("tally/form-response-all-types.json", {
  _meta: meta(
    "https://tally.so/help/webhooks",
    "The 'Example webhook event' (every field type), verbatim. rawBody is JSON.stringify of it, which is what Tally's sample code signs. Signature: base64 HMAC-SHA256 computed by this script with node:crypto. Whether Tally signs the exact raw bytes is probe T1.",
  ),
  headers: {
    "user-agent": "Tally Webhooks",
    "content-type": "application/json",
  },
  secret: tallySecret,
  rawBody: tallyRaw,
  signature: createHmac("sha256", tallySecret)
    .update(tallyRaw)
    .digest("base64"),
  body: tally,
});
console.log("fixtures written");
