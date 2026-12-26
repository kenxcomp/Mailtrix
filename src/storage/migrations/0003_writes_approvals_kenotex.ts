const UUID = (column: string) => `CHECK (length(${column}) = 36)`;
const SHA256 = (column: string) => `CHECK (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;
const POLICY = "('read_only','drafts_only','triage_actions','gated_send')";
const ACTIONS = "'send','forward','delete','label','archive','quarantine','kenotex_todo','kenotex_event'";
const MESSAGE_OF_ACCOUNT = (column: string) => `NEW.${column} IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM messages WHERE id = NEW.${column} AND account_id = NEW.account_id)`;

/**
 * Additive for the user: no row and no meaning is lost. Only `audit_log` is rebuilt, because SQLite cannot relax the
 * CHECK on `actor`. Rows and ids stay.
 *
 * The triggers are the last line of defense of plan 3, sections 5 and 7. They hold for every writer, also one with a
 * bug and a command of the previous version. `INSERT OR REPLACE` removes the row it replaces without a delete trigger,
 * so each protected table refuses an insert that meets an existing row through any unique key. Tables with a text key
 * have no rowid, which would be one more such key.
 */
export const up = `
ALTER TABLE accounts ADD COLUMN write_policy TEXT NOT NULL DEFAULT 'read_only' CHECK (write_policy IN ${POLICY});
ALTER TABLE accounts ADD COLUMN granted_policy TEXT NOT NULL DEFAULT 'read_only' CHECK (granted_policy IN ${POLICY});
ALTER TABLE accounts ADD COLUMN smtp_host TEXT;
ALTER TABLE accounts ADD COLUMN smtp_port INTEGER CHECK (smtp_port BETWEEN 1 AND 65535);
ALTER TABLE accounts ADD COLUMN smtp_tls_mode TEXT CHECK (smtp_tls_mode IN ('tls','starttls'));
ALTER TABLE accounts ADD COLUMN smtp_username TEXT;
ALTER TABLE accounts ADD COLUMN smtp_trusted_cert_pem TEXT;
ALTER TABLE accounts ADD COLUMN smtp_sent_copy TEXT CHECK (smtp_sent_copy IN ('append','server'));
ALTER TABLE accounts ADD COLUMN folders_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(folders_json) = 'object');

-- An acting rule counts only with an authorization. A command of the previous version does not know the column, so
-- whatever it changes about a rule takes the permission away. Set it in a statement after the one that enables the rule.
ALTER TABLE rules ADD COLUMN authorization TEXT;
CREATE TRIGGER rules_authorization AFTER UPDATE OF enabled, match_json, action_json ON rules
WHEN NEW.authorization IS NOT NULL AND (NEW.enabled <> OLD.enabled OR NEW.match_json <> OLD.match_json OR NEW.action_json <> OLD.action_json)
BEGIN UPDATE rules SET authorization = NULL WHERE id = NEW.id; END;

-- Null in both for mail stored before this version: its order of references and its Reply-To are not known.
ALTER TABLE messages ADD COLUMN reply_to_address TEXT;
ALTER TABLE messages ADD COLUMN references_json TEXT CHECK (references_json IS NULL OR json_type(references_json) = 'array');

-- Whether Gmail has the message in the inbox, which need not be synced. The same in every row of the message; null for
-- Outlook, and until the state of the message is read.
ALTER TABLE remote_items ADD COLUMN in_inbox INTEGER CHECK (in_inbox IN (0,1));
-- For mail that the last sync found in the inbox it is known. The next sync reads the state of all other mail that is in
-- a label or waits to be loaded into one, which leaves stored mail visible and loads none of it again.
WITH gmail AS (SELECT b.account_id, b.path, i.epoch_id, i.remote_id, i.state FROM accounts a JOIN mailboxes b ON b.account_id = a.id
  JOIN remote_items i ON i.epoch_id = b.current_epoch_id WHERE a.provider = 'gmail')
UPDATE remote_items SET in_inbox = 1 WHERE (epoch_id, remote_id) IN (SELECT g.epoch_id, g.remote_id
  FROM gmail inbox JOIN gmail g ON g.account_id = inbox.account_id AND g.remote_id = inbox.remote_id WHERE inbox.path = 'INBOX' AND inbox.state IN ('stored','pending'));
UPDATE remote_items SET state = 'check' WHERE in_inbox IS NULL AND state IN ('stored','pending')
  AND epoch_id IN (SELECT b.current_epoch_id FROM mailboxes b JOIN accounts a ON a.id = b.account_id WHERE a.provider = 'gmail');

ALTER TABLE notifications ADD COLUMN topic TEXT CHECK (topic IS NULL OR (kind = 'system' AND topic IN ('quarantined','quarantine_failed','approval_waiting')));
ALTER TABLE notifications ADD COLUMN topic_json TEXT CHECK (topic_json IS NULL OR json_type(topic_json) = 'object');
CREATE TABLE notice_cursors (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  topic TEXT NOT NULL CHECK (topic IN ('quarantined','quarantine_failed','approval_waiting')),
  upto INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (account_id, topic)
) STRICT, WITHOUT ROWID;

CREATE TABLE drafts (
  id TEXT PRIMARY KEY ${UUID('id')}, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('reply','reply_all','forward','new')), source_message_id INTEGER,
  state TEXT NOT NULL CHECK (state IN ('generating','ready','discarded')), revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  save_to TEXT NOT NULL CHECK (save_to IN ('local','provider')),
  to_json TEXT NOT NULL CHECK (json_type(to_json) = 'array'), cc_json TEXT NOT NULL CHECK (json_type(cc_json) = 'array'),
  subject TEXT NOT NULL, body_text TEXT NOT NULL, include_quote INTEGER NOT NULL CHECK (include_quote IN (0,1)), intent TEXT,
  engine TEXT CHECK (engine IN ('given','llm','template')), fallback_reason TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('cli','mcp','rule')), rule_id INTEGER, rule_authorization TEXT,
  save_queued INTEGER NOT NULL DEFAULT 0 CHECK (save_queued IN (0,1)),
  claim TEXT, claimed_until INTEGER, starts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK ((kind = 'new') = (source_message_id IS NULL)), CHECK (state <> 'generating' OR intent IS NOT NULL),
  CHECK ((created_by = 'rule') = (rule_id IS NOT NULL)), CHECK ((rule_id IS NULL) = (rule_authorization IS NULL)),
  CHECK ((claim IS NULL) = (claimed_until IS NULL))
) STRICT, WITHOUT ROWID;
CREATE INDEX drafts_account ON drafts(account_id, state);
CREATE UNIQUE INDEX drafts_rule_message ON drafts(source_message_id) WHERE created_by = 'rule';
CREATE TRIGGER drafts_insert BEFORE INSERT ON drafts BEGIN
  SELECT RAISE(ABORT, 'drafts: the row exists') WHERE EXISTS (SELECT 1 FROM drafts d
    WHERE d.id = NEW.id OR (NEW.created_by = 'rule' AND d.created_by = 'rule' AND d.source_message_id = NEW.source_message_id));
  SELECT RAISE(ABORT, 'drafts: message of another account') WHERE ${MESSAGE_OF_ACCOUNT('source_message_id')};
END;
CREATE TRIGGER drafts_identity BEFORE UPDATE OF id, account_id, kind, source_message_id, created_by, rule_id, rule_authorization, created_at ON drafts
WHEN NEW.id <> OLD.id OR NEW.account_id <> OLD.account_id OR NEW.kind <> OLD.kind OR NEW.source_message_id IS NOT OLD.source_message_id
  OR NEW.created_by <> OLD.created_by OR NEW.rule_id IS NOT OLD.rule_id OR NEW.rule_authorization IS NOT OLD.rule_authorization OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'drafts: origin cannot change'); END;

CREATE TABLE approval_requests (
  id TEXT PRIMARY KEY ${UUID('id')}, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN (${ACTIONS})), actor TEXT NOT NULL CHECK (actor IN ('cli','mcp','daemon')),
  target_message_id INTEGER, target_key TEXT, recipients_json TEXT NOT NULL CHECK (json_type(recipients_json) = 'array'), subject TEXT,
  content_json TEXT NOT NULL CHECK (json_type(content_json) = 'object'), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  payload_sha256 TEXT NOT NULL ${SHA256('payload_sha256')}
) STRICT, WITHOUT ROWID;
CREATE INDEX approval_requests_account ON approval_requests(account_id, created_at);
CREATE TRIGGER approval_requests_insert BEFORE INSERT ON approval_requests BEGIN
  SELECT RAISE(ABORT, 'approval_requests: the row exists') WHERE EXISTS (SELECT 1 FROM approval_requests WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'approval_requests: message of another account') WHERE ${MESSAGE_OF_ACCOUNT('target_message_id')};
END;
CREATE TRIGGER approval_requests_no_update BEFORE UPDATE ON approval_requests BEGIN SELECT RAISE(ABORT, 'approval_requests cannot change'); END;
CREATE TRIGGER approval_requests_no_delete BEFORE DELETE ON approval_requests WHEN EXISTS (SELECT 1 FROM accounts WHERE id = OLD.account_id)
BEGIN SELECT RAISE(ABORT, 'approval_requests go with their account only'); END;

CREATE TABLE approval_decisions (
  request_id TEXT PRIMARY KEY REFERENCES approval_requests(id) ON DELETE CASCADE, decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  payload_sha256 TEXT NOT NULL ${SHA256('payload_sha256')}, decided_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TRIGGER approval_decisions_insert BEFORE INSERT ON approval_decisions BEGIN
  SELECT RAISE(ABORT, 'approval_decisions: already decided') WHERE EXISTS (SELECT 1 FROM approval_decisions WHERE request_id = NEW.request_id);
  SELECT RAISE(ABORT, 'approval_decisions: no request with this content')
    WHERE NOT EXISTS (SELECT 1 FROM approval_requests WHERE id = NEW.request_id AND payload_sha256 = NEW.payload_sha256);
END;
CREATE TRIGGER approval_decisions_no_update BEFORE UPDATE ON approval_decisions BEGIN SELECT RAISE(ABORT, 'approval_decisions cannot change'); END;
CREATE TRIGGER approval_decisions_no_delete BEFORE DELETE ON approval_decisions WHEN EXISTS (SELECT 1 FROM approval_requests WHERE id = OLD.request_id)
BEGIN SELECT RAISE(ABORT, 'approval_decisions go with their account only'); END;

CREATE TABLE operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (${ACTIONS},'save_draft')), approval_id TEXT, rule_id INTEGER, rule_authorization TEXT, draft_id TEXT, message_id INTEGER,
  params_json TEXT CHECK (params_json IS NULL OR json_type(params_json) = 'object'), dedup_key TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','running','done','failed','unknown')), attempts INTEGER NOT NULL DEFAULT 0, not_before INTEGER,
  claim TEXT, claimed_until INTEGER, dispatched_at INTEGER, outcome TEXT, created_at INTEGER NOT NULL, finished_at INTEGER,
  CHECK (approval_id IS NOT NULL OR CASE WHEN kind IN ('send','forward','delete') THEN 0 WHEN kind = 'save_draft' THEN draft_id IS NOT NULL ELSE rule_id IS NOT NULL END),
  CHECK (approval_id IS NULL OR (rule_id IS NULL AND state <> 'pending')), CHECK ((rule_id IS NULL) = (rule_authorization IS NULL)),
  CHECK (state <> 'running' OR (claim IS NOT NULL AND claimed_until IS NOT NULL)), CHECK (state <> 'pending' OR dispatched_at IS NULL),
  CHECK ((state IN ('done','failed','unknown')) = (outcome IS NOT NULL)), CHECK ((outcome IS NULL) = (finished_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX operations_approval ON operations(approval_id) WHERE approval_id IS NOT NULL;
CREATE UNIQUE INDEX operations_dedup ON operations(account_id, dedup_key) WHERE dedup_key IS NOT NULL AND state <> 'failed';
CREATE INDEX operations_open ON operations(account_id, state) WHERE state IN ('pending','running');
CREATE TRIGGER operations_insert BEFORE INSERT ON operations BEGIN
  SELECT RAISE(ABORT, 'operations: the row exists') WHERE EXISTS (SELECT 1 FROM operations o WHERE o.id = NEW.id OR o.approval_id = NEW.approval_id
    OR (o.account_id = NEW.account_id AND o.dedup_key = NEW.dedup_key AND o.state <> 'failed' AND NEW.state <> 'failed'));
  SELECT RAISE(ABORT, 'operations: no approval for this') WHERE NEW.approval_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM approval_requests r JOIN approval_decisions d ON d.request_id = r.id
    WHERE r.id = NEW.approval_id AND r.account_id = NEW.account_id AND r.action = NEW.kind AND r.target_message_id IS NEW.message_id AND d.decision = 'approved');
  SELECT RAISE(ABORT, 'operations: message of another account') WHERE ${MESSAGE_OF_ACCOUNT('message_id')};
  -- The draft of an approved request may be gone already. The request holds its own copy.
  SELECT RAISE(ABORT, 'operations: no such draft in this account') WHERE EXISTS (SELECT 1 FROM drafts WHERE id = NEW.draft_id AND account_id <> NEW.account_id)
    OR (NEW.kind = 'save_draft' AND NOT EXISTS (SELECT 1 FROM drafts WHERE id = NEW.draft_id));
END;
CREATE TRIGGER operations_update BEFORE UPDATE ON operations BEGIN
  SELECT RAISE(ABORT, 'operations: the end is final') WHERE OLD.state IN ('done','failed','unknown');
  SELECT RAISE(ABORT, 'operations: identity cannot change') WHERE NEW.id <> OLD.id OR NEW.account_id <> OLD.account_id OR NEW.kind <> OLD.kind
    OR NEW.approval_id IS NOT OLD.approval_id OR NEW.rule_id IS NOT OLD.rule_id OR NEW.rule_authorization IS NOT OLD.rule_authorization
    OR NEW.draft_id IS NOT OLD.draft_id OR NEW.message_id IS NOT OLD.message_id OR NEW.dedup_key IS NOT OLD.dedup_key OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'operations: parameters are set once') WHERE OLD.params_json IS NOT NULL AND NEW.params_json IS NOT OLD.params_json;
  SELECT RAISE(ABORT, 'operations: the claim cannot be taken over') WHERE OLD.state = 'running' AND NEW.state = 'running' AND NEW.claim IS NOT OLD.claim;
  SELECT RAISE(ABORT, 'operations: dispatched_at belongs to the claim') WHERE NEW.dispatched_at IS NOT OLD.dispatched_at
    AND NOT (OLD.dispatched_at IS NULL AND OLD.state = 'running' AND NEW.state = 'running') AND NOT (NEW.dispatched_at IS NULL AND NEW.state = 'pending');
END;
CREATE TRIGGER operations_no_delete BEFORE DELETE ON operations WHEN EXISTS (SELECT 1 FROM accounts WHERE id = OLD.account_id)
BEGIN SELECT RAISE(ABORT, 'operations go with their account only'); END;

CREATE TABLE kenotex_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  identity TEXT, category_id TEXT, category_name TEXT, revision TEXT NOT NULL,
  CHECK (enabled = 0 OR (identity IS NOT NULL AND category_id IS NOT NULL AND category_name IS NOT NULL))
) STRICT;
INSERT INTO kenotex_settings (id, enabled, revision) VALUES (1, 0, lower(hex(randomblob(16))));
CREATE TABLE kenotex_accounts (account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE) STRICT, WITHOUT ROWID;

CREATE TABLE audit_log_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL CHECK (actor IN ('daemon','cli','mcp')),
  event TEXT NOT NULL, account_id TEXT, detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
  message_id INTEGER, approval_id TEXT, outcome TEXT, hash TEXT ${SHA256('hash')}
) STRICT;
INSERT INTO audit_log_new (id, at, actor, event, account_id, detail_json) SELECT id, at, actor, event, account_id, detail_json FROM audit_log ORDER BY id;
DROP TABLE audit_log;
ALTER TABLE audit_log_new RENAME TO audit_log;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
-- An id that SQLite chooses is still -1 in the first trigger, so the second one looks at the real one.
CREATE TRIGGER audit_log_order BEFORE INSERT ON audit_log WHEN NEW.id <> -1 AND NEW.id <= (SELECT max(id) FROM audit_log)
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_last AFTER INSERT ON audit_log WHEN NEW.id < 1 OR NEW.id <> (SELECT max(id) FROM audit_log)
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;
