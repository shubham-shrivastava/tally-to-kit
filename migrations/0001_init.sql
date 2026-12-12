-- Tally to Kit: initial schema.
-- The inbox row is the source of truth for every submission. It is written
-- before Tally gets its 2xx, and every Kit write is driven from it.
-- Times are integer milliseconds since the Unix epoch.

CREATE TABLE accounts (
  id                      INTEGER PRIMARY KEY,           -- Kit account id
  name                    TEXT,
  plan_type               TEXT,
  on_trial                INTEGER,
  trial_lapse_date        TEXT,
  status                  TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'needs_reauth', 'plan_lapsed', 'uninstalled')),
  status_reason           TEXT,
  kit_webhook_endpoint_id INTEGER,
  kit_webhook_secret_enc  TEXT,
  next_recheck_at         INTEGER,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
);

CREATE TABLE connections (
  id                 TEXT PRIMARY KEY,                    -- random 128-bit, base32; part of the webhook URL
  account_id         INTEGER NOT NULL REFERENCES accounts(id),
  source             TEXT NOT NULL DEFAULT 'tally',
  name               TEXT NOT NULL,
  source_form_id     TEXT,
  signing_secret_enc TEXT,
  require_signature  INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'paused', 'mapping_broken', 'deleted')),
  status_reason      TEXT,
  created_at         INTEGER NOT NULL
);
CREATE INDEX connections_account ON connections(account_id);

CREATE TABLE mappings (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id),
  version       INTEGER NOT NULL,
  json          TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE inbox (
  connection_id     TEXT NOT NULL,
  submission_id     TEXT NOT NULL,
  account_id        INTEGER NOT NULL,
  event_id          TEXT,
  content_hash      TEXT NOT NULL,
  content_version   INTEGER NOT NULL DEFAULT 1,
  occurred_at       INTEGER NOT NULL,
  received_at       INTEGER NOT NULL,
  email_hash        TEXT,
  payload_enc       TEXT,
  status            TEXT NOT NULL
                    CHECK (status IN ('pending', 'leased', 'done', 'parked', 'failed')),
  park_reason       TEXT,
  outcome           TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  first_attempt_at  INTEGER,
  next_attempt_at   INTEGER NOT NULL,
  lease_until       INTEGER,
  lease_id          TEXT,
  kit_subscriber_id INTEGER,
  last_error_class  TEXT,
  last_kit_status   INTEGER,
  mapping_version   INTEGER,
  done_at           INTEGER,
  test_run_id       TEXT,
  PRIMARY KEY (connection_id, submission_id)
);
CREATE INDEX inbox_due ON inbox(status, next_attempt_at);
CREATE INDEX inbox_account ON inbox(account_id, status, occurred_at);
CREATE INDEX inbox_run ON inbox(test_run_id);

-- Ordering watermark: the newest submission time whose fields were written
-- for one person in one Kit account.
CREATE TABLE applied (
  account_id        INTEGER NOT NULL,
  email_hash        TEXT NOT NULL,
  last_occurred_at  INTEGER NOT NULL,
  kit_subscriber_id INTEGER,
  PRIMARY KEY (account_id, email_hash)
);

-- Kit webhook dedupe, on each event's UUID id (not delivery_id).
CREATE TABLE seen_kit_events (
  event_id    TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);

-- Append-only event log; feeds /status.json. Never holds personal data.
CREATE TABLE events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  account_id    INTEGER,
  connection_id TEXT,
  submission_id TEXT,
  kind          TEXT NOT NULL,
  attempt       INTEGER,
  kit_status    INTEGER,
  duration_ms   INTEGER,
  detail        TEXT
);
CREATE INDEX events_kind_ts ON events(kind, ts);
