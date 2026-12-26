/**
 * Additive for the user: no row and no meaning is lost. SQLite cannot relax a CHECK or a NOT NULL, so
 * `credential_refs` and `accounts` are rebuilt with identical content. The new table is filled first, then the old one
 * is dropped and the new one takes its name. The old table is never renamed, because SQLite would then rewrite the
 * references of its children. This needs foreign keys to be off (`rebuildsTables`), or the DROP would cascade.
 */
export const up = `
CREATE TABLE credential_refs_new (
  ref TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('imap','llm','oauth','channel')),
  state TEXT NOT NULL CHECK (state IN ('creating','active','deleting')), updated_at INTEGER NOT NULL,
  parts INTEGER NOT NULL DEFAULT 0 CHECK (parts >= 0)
) STRICT;
INSERT INTO credential_refs_new (ref, kind, state, updated_at) SELECT ref, kind, state, updated_at FROM credential_refs;
DROP TABLE credential_refs;
ALTER TABLE credential_refs_new RENAME TO credential_refs;

CREATE TABLE accounts_new (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*'),
  generation TEXT NOT NULL, credential_ref TEXT NOT NULL REFERENCES credential_refs(ref),
  label TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider IN ('imap','gmail','outlook')),
  address TEXT NOT NULL, host TEXT, port INTEGER CHECK (port BETWEEN 1 AND 65535),
  tls_mode TEXT CHECK (tls_mode IN ('tls','starttls')), trusted_cert_pem TEXT,
  username TEXT, poll_seconds INTEGER NOT NULL DEFAULT 120 CHECK (poll_seconds BETWEEN 60 AND 300),
  trusted_authserv_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(trusted_authserv_ids)),
  egress_policy TEXT NOT NULL DEFAULT 'local_only' CHECK (egress_policy IN ('local_only','cloud_metadata','cloud_full')),
  llm_profile_id TEXT REFERENCES llm_profiles(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)), created_at INTEGER NOT NULL,
  oauth_client_id TEXT, oauth_tenant TEXT, remote_identity TEXT,
  CHECK (CASE provider
    WHEN 'imap' THEN host IS NOT NULL AND port IS NOT NULL AND tls_mode IS NOT NULL AND username IS NOT NULL
      AND oauth_client_id IS NULL AND remote_identity IS NULL
    ELSE host IS NULL AND port IS NULL AND tls_mode IS NULL AND username IS NULL AND trusted_cert_pem IS NULL
      AND oauth_client_id IS NOT NULL END),
  CHECK ((provider = 'outlook') = (oauth_tenant IS NOT NULL))
) STRICT;
INSERT INTO accounts_new (id, generation, credential_ref, label, provider, address, host, port, tls_mode, trusted_cert_pem, username,
    poll_seconds, trusted_authserv_ids, egress_policy, llm_profile_id, enabled, created_at)
  SELECT id, generation, credential_ref, label, provider, address, host, port, tls_mode, trusted_cert_pem, username,
    poll_seconds, trusted_authserv_ids, egress_policy, llm_profile_id, enabled, created_at FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_new RENAME TO accounts;
CREATE INDEX accounts_profile ON accounts(llm_profile_id);

ALTER TABLE account_status ADD COLUMN retry_after_until INTEGER;

ALTER TABLE mailbox_epochs ADD COLUMN cursor TEXT;
ALTER TABLE mailbox_epochs ADD COLUMN remote_mailbox_id TEXT;
ALTER TABLE mailbox_epochs ADD COLUMN round INTEGER;
ALTER TABLE mailbox_epochs ADD COLUMN listing TEXT CHECK (listing IN ('reading','choosing','done'));

ALTER TABLE messages ADD COLUMN provider_thread_id TEXT;
ALTER TABLE messages ADD COLUMN priority TEXT CHECK (priority IN ('high','normal','low'));
CREATE INDEX messages_provider_thread ON messages(account_id, provider_thread_id);

CREATE TABLE remote_items (
  epoch_id INTEGER NOT NULL REFERENCES mailbox_epochs(id) ON DELETE CASCADE, remote_id TEXT NOT NULL,
  uid INTEGER NOT NULL, received_at INTEGER, size INTEGER, thread_key TEXT,
  seen INTEGER CHECK (seen IN (0,1)), flagged INTEGER CHECK (flagged IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('check','pending','stored','absent','skipped')),
  round INTEGER NOT NULL DEFAULT 0, position INTEGER, failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (epoch_id, remote_id), UNIQUE (epoch_id, uid)
) STRICT;
CREATE INDEX remote_items_state ON remote_items(epoch_id, state);

DELETE FROM notifications WHERE id IN (
  SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY message_id ORDER BY
      CASE state WHEN 'sent' THEN 0 WHEN 'sending' THEN 1 WHEN 'pending' THEN 2 WHEN 'suppressed' THEN 3 ELSE 4 END, sent_at DESC, id) AS place
    FROM notifications WHERE kind = 'message') WHERE place > 1);
UPDATE notifications SET channel = 'native',
  dedup_key = CASE kind WHEN 'message' THEN 'message:' || message_id ELSE dedup_key END || ':native';

CREATE TABLE notifier_channels (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*'),
  kind TEXT NOT NULL CHECK (kind IN ('native','webhook','telegram','feishu')),
  credential_ref TEXT REFERENCES credential_refs(ref),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  min_severity TEXT NOT NULL DEFAULT 'important' CHECK (min_severity IN ('important','urgent')),
  content TEXT NOT NULL DEFAULT 'minimal' CHECK (content IN ('minimal','metadata','full')),
  account_ids TEXT CHECK (account_ids IS NULL OR json_type(account_ids) = 'array'),
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)), created_at INTEGER NOT NULL,
  last_result TEXT CHECK (last_result IN ('sent','failed')), last_reason TEXT,
  CHECK ((kind = 'native') = (id = 'native')), CHECK ((kind = 'native') = (credential_ref IS NULL))
) STRICT;
INSERT INTO notifier_channels (id, kind, content, created_at) VALUES ('native', 'native', 'full', unixepoch() * 1000);
-- Phase 1 did not store when a failed delivery ended, so the order of creation stands for the order of completion.
UPDATE notifier_channels SET (last_result, last_reason) = (
  SELECT state, CASE state WHEN 'failed' THEN reason END FROM notifications WHERE channel = 'native' AND state IN ('sent','failed') ORDER BY id DESC LIMIT 1)
WHERE id = 'native';

CREATE TABLE digest_sections (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*' AND id <> 'none'),
  title TEXT NOT NULL, position INTEGER NOT NULL
) STRICT;
ALTER TABLE subscriptions ADD COLUMN section_id TEXT REFERENCES digest_sections(id) ON DELETE SET NULL;
CREATE INDEX subscriptions_section ON subscriptions(section_id);
`;
