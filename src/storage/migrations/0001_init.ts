export const up = `
CREATE TABLE credential_refs (
  ref TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('imap','llm')),
  state TEXT NOT NULL CHECK (state IN ('creating','active','deleting')), updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE llm_profiles (
  id TEXT PRIMARY KEY, generation TEXT NOT NULL, credential_ref TEXT REFERENCES credential_refs(ref),
  provider TEXT NOT NULL CHECK (provider IN ('openai-compatible','anthropic','gemini','ollama')),
  base_url TEXT NOT NULL, model TEXT NOT NULL,
  runs_locally INTEGER NOT NULL DEFAULT 0 CHECK (runs_locally IN (0,1)),
  daily_limit INTEGER NOT NULL DEFAULT 500 CHECK (daily_limit > 0)
) STRICT;

CREATE TABLE accounts (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*'),
  generation TEXT NOT NULL, credential_ref TEXT NOT NULL REFERENCES credential_refs(ref),
  label TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider = 'imap'),
  address TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  tls_mode TEXT NOT NULL CHECK (tls_mode IN ('tls','starttls')), trusted_cert_pem TEXT,
  username TEXT NOT NULL, poll_seconds INTEGER NOT NULL DEFAULT 120 CHECK (poll_seconds BETWEEN 60 AND 300),
  trusted_authserv_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(trusted_authserv_ids)),
  egress_policy TEXT NOT NULL DEFAULT 'local_only' CHECK (egress_policy IN ('local_only','cloud_metadata','cloud_full')),
  llm_profile_id TEXT REFERENCES llm_profiles(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)), created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX accounts_profile ON accounts(llm_profile_id);

CREATE TABLE account_status (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok','backoff','auth_failed','credential_missing','credential_unavailable')),
  error_code TEXT, failures INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, last_success_at INTEGER
) STRICT;

CREATE TABLE mailboxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  current_epoch_id INTEGER REFERENCES mailbox_epochs(id) ON DELETE SET NULL,
  error_code TEXT, last_success_at INTEGER, UNIQUE (account_id, path)
) STRICT;

CREATE TABLE mailbox_epochs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  uid_validity TEXT NOT NULL, last_uid INTEGER NOT NULL, backfill_through INTEGER NOT NULL,
  since INTEGER NOT NULL, live_after INTEGER NOT NULL,
  is_first INTEGER NOT NULL CHECK (is_first IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('building','active')), created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX mailbox_epochs_mailbox ON mailbox_epochs(mailbox_id);
CREATE INDEX mailboxes_epoch ON mailboxes(current_epoch_id);

CREATE TABLE uid_failures (
  epoch_id INTEGER NOT NULL REFERENCES mailbox_epochs(id) ON DELETE CASCADE, uid INTEGER NOT NULL,
  failures INTEGER NOT NULL, PRIMARY KEY (epoch_id, uid)
) STRICT;

CREATE TABLE threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  last_message_at INTEGER NOT NULL
) STRICT;
CREATE INDEX threads_account ON threads(account_id);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  content_key TEXT NOT NULL, thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id_header TEXT, subject TEXT NOT NULL, from_name TEXT, from_address TEXT,
  to_json TEXT NOT NULL CHECK (json_valid(to_json)), cc_json TEXT NOT NULL CHECK (json_valid(cc_json)),
  sent_at INTEGER, received_at INTEGER NOT NULL, size INTEGER NOT NULL,
  body_text TEXT NOT NULL, body_main TEXT NOT NULL,
  parse_status TEXT NOT NULL CHECK (parse_status IN ('ok','partial','failed')),
  origin TEXT NOT NULL CHECK (origin IN ('live','backfill')),
  is_bulk INTEGER NOT NULL CHECK (is_bulk IN (0,1)),
  security_json TEXT NOT NULL CHECK (json_valid(security_json)),
  UNIQUE (account_id, content_key)
) STRICT;
CREATE INDEX messages_order ON messages(received_at DESC, id DESC);
CREATE INDEX messages_thread ON messages(thread_id, received_at DESC);
CREATE INDEX messages_header ON messages(account_id, message_id_header);

CREATE TABLE message_locations (
  epoch_id INTEGER NOT NULL REFERENCES mailbox_epochs(id) ON DELETE CASCADE, uid INTEGER NOT NULL,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  seen INTEGER NOT NULL CHECK (seen IN (0,1)), flagged INTEGER NOT NULL CHECK (flagged IN (0,1)),
  removed_at INTEGER, PRIMARY KEY (epoch_id, uid)
) STRICT;
CREATE INDEX message_locations_message ON message_locations(message_id);

CREATE TABLE message_refs (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, ref TEXT NOT NULL,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  PRIMARY KEY (account_id, ref, message_id)
) STRICT;
CREATE INDEX message_refs_message ON message_refs(message_id);

CREATE TABLE attachments (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  filename TEXT, mime_type TEXT, size INTEGER, PRIMARY KEY (message_id, position)
) STRICT;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  subject, from_name, from_address, body_text, content='messages', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, subject, from_name, from_address, body_text)
  VALUES (new.id, new.subject, new.from_name, new.from_address, new.body_text);
END;
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_address, body_text)
  VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.body_text);
END;
CREATE TRIGGER messages_fts_update AFTER UPDATE OF subject, from_name, from_address, body_text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, from_name, from_address, body_text)
  VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.body_text);
  INSERT INTO messages_fts(rowid, subject, from_name, from_address, body_text)
  VALUES (new.id, new.subject, new.from_name, new.from_address, new.body_text);
END;

CREATE TABLE rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, position INTEGER NOT NULL UNIQUE, name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  match_json TEXT NOT NULL CHECK (json_valid(match_json)), action_json TEXT NOT NULL CHECK (json_valid(action_json))
) STRICT;
CREATE TABLE preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 500)
) STRICT;
CREATE TABLE rulebook_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL) STRICT;
INSERT INTO rulebook_meta (id, version) VALUES (1, 1);

CREATE TABLE llm_usage (
  day TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (day, account_id, profile_id)
) STRICT;
CREATE INDEX llm_usage_account ON llm_usage(account_id);

CREATE TABLE triage_jobs (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending','running','done')), starts INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX triage_jobs_state ON triage_jobs(state) WHERE state <> 'done';
CREATE TABLE triage_results (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  engine TEXT NOT NULL CHECK (engine IN ('llm','rules')), category TEXT NOT NULL, severity TEXT NOT NULL,
  summary TEXT NOT NULL, reason TEXT, fallback_reason TEXT, rulebook_version INTEGER NOT NULL,
  profile_id TEXT, created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, dedup_key TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE, thread_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('message','storm','system')), severity TEXT NOT NULL, channel TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','suppressed','failed')), reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, crash_retried INTEGER NOT NULL DEFAULT 0 CHECK (crash_retried IN (0,1)),
  storm_exempt INTEGER NOT NULL DEFAULT 0 CHECK (storm_exempt IN (0,1)), suppressed_count INTEGER NOT NULL DEFAULT 0,
  not_before INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER
) STRICT;
CREATE INDEX notifications_open ON notifications(account_id, state) WHERE state IN ('pending','sending');
CREATE INDEX notifications_thread ON notifications(thread_id, sent_at);
CREATE INDEX notifications_message ON notifications(message_id);

CREATE TABLE subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  list_key TEXT NOT NULL, display_name TEXT, sender_address TEXT,
  has_unsubscribe INTEGER NOT NULL CHECK (has_unsubscribe IN (0,1)), UNIQUE (account_id, list_key)
) STRICT;
CREATE TABLE digest_entries (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE, received_at INTEGER NOT NULL
) STRICT;
CREATE INDEX digest_entries_subscription ON digest_entries(subscription_id, received_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL CHECK (actor IN ('daemon','cli')),
  event TEXT NOT NULL, account_id TEXT, detail_json TEXT NOT NULL CHECK (json_valid(detail_json))
) STRICT;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;
