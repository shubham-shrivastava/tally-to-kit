-- Tally to Kit schema. Times are milliseconds since the Unix epoch.

-- One row per Kit account that installed the app.
CREATE TABLE accounts (
  id         INTEGER PRIMARY KEY,          -- Kit account id
  name       TEXT,
  -- active, needs_reauth (Kit refused our tokens) or no_access (Kit refused a fresh token, e.g. a lapsed plan)
  status     TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);

-- One row per Tally form the creator connected.
CREATE TABLE connections (
  id                 TEXT PRIMARY KEY,     -- random, part of the webhook URL
  account_id         INTEGER NOT NULL REFERENCES accounts(id),
  name               TEXT NOT NULL,
  signing_secret_enc TEXT NOT NULL,        -- encrypted
  mapping_json       TEXT,                 -- null until the creator saves a mapping
  fields_json        TEXT,                 -- questions of the newest submission (labels only, no answers)
  created_at         INTEGER NOT NULL
);
CREATE INDEX connections_account ON connections(account_id);

-- One row per Tally submission. Written before Tally gets its 200.
CREATE TABLE submissions (
  connection_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  account_id    INTEGER NOT NULL,
  content_hash  TEXT NOT NULL,             -- a resend with the same answers is a duplicate
  payload_enc   TEXT,                      -- encrypted; cleared once the submission is in Kit
  status        TEXT NOT NULL CHECK (status IN ('pending', 'done', 'parked', 'failed')),
  reason        TEXT,                      -- why it is parked or failed
  received_at   INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (connection_id, submission_id)
);
CREATE INDEX submissions_account ON submissions(account_id, status);
