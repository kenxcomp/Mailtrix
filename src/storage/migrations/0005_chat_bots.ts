import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { verifyChain } from '../audit.ts';
import { up as writes } from './0003_writes_approvals_kenotex.ts';
import { up as attachments } from './0004_instructions_schedules_attachments.ts';

const SHA256 = (column: string) => `CHECK (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;
const ACCOUNT = 'REFERENCES accounts(id) ON DELETE CASCADE';

/** One statement of an earlier migration, word for word. None of them can change any more. */
function earlier(sql: string, start: string, end: string): string {
  const from = sql.indexOf(start);
  const to = sql.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`migration 5: no statement "${start}"`);
  return sql.slice(from, to + end.length);
}
const trigger = (name: string, sql = writes): string => earlier(sql, `CREATE TRIGGER ${name} `, 'END;');
const index = (name: string): string => { const at = writes.indexOf(`INDEX ${name} `); return earlier(writes.slice(writes.lastIndexOf('CREATE', at)), 'CREATE', ';'); };
/** The table of migration 3 under a temporary name, with the new values in its lists. */
function rebuilt(table: string, name: string, changes: readonly (readonly [string, string])[]): string {
  let sql = earlier(writes, `CREATE TABLE ${name} (`, ') STRICT').replace(`CREATE TABLE ${name} (`, `CREATE TABLE ${table}_new (`);
  for (const [from, to] of changes) {
    if (!sql.includes(from)) throw new Error(`migration 5: ${table} has no ${from}`);
    sql = sql.replace(from, to);
  }
  return sql;
}
const MOVE = ["'quarantine','kenotex_todo'", "'quarantine','move','kenotex_todo'"] as const;
/** Keeps the highest id that was ever given, also if its row went with an account. */
const keepSequence = (table: string) => `DELETE FROM sqlite_sequence WHERE name = '${table}_new';
INSERT INTO sqlite_sequence (name, seq) SELECT '${table}_new', seq FROM sqlite_sequence WHERE name = '${table}';`;

const REQUEST = 'id, account_id, action, actor, target_message_id, target_key, recipients_json, subject, content_json, created_at, expires_at, payload_sha256';
const OPERATION = `id, account_id, kind, approval_id, rule_id, rule_authorization, draft_id, message_id, params_json, dedup_key, state, attempts, not_before,
  claim, claimed_until, dispatched_at, outcome, created_at, finished_at`;
const AUDIT = 'id, at, actor, event, account_id, detail_json, message_id, approval_id, outcome, hash';

/**
 * What must be the same before and after: whether every page and index is sound, every row of the rebuilt tables, and how
 * far the chain of the log holds. A chain that was broken before does not stop the upgrade, because nothing can repair it.
 */
export function check(db: DatabaseSync): string {
  const problems = db.prepare('PRAGMA integrity_check').all().map((row) => String(row['integrity_check']));
  if (problems.length !== 1 || problems[0] !== 'ok') throw new Error('the database is damaged');
  const rows = createHash('sha256');
  for (const [table, columns] of [['approval_requests', REQUEST], ['operations', OPERATION], ['audit_log', AUDIT]] as const) {
    rows.update(`${table}\n`);
    for (const row of db.prepare(`SELECT ${columns} FROM ${table} ORDER BY id`).iterate()) rows.update(`${JSON.stringify(Object.values(row))}\n`);
  }
  return JSON.stringify([rows.digest('hex'), verifyChain(db)]);
}

/**
 * Three tables are rebuilt, because SQLite cannot change a CHECK: the actor `chat` and the action `move` are new in them.
 * No row, id, index or trigger changes. The triggers of other tables that name `approval_requests` have to go before it is
 * renamed, and come back afterwards.
 *
 * As in the migrations before, every new table refuses an insert that meets an existing row through any unique key, so
 * `ON CONFLICT` cannot be used: look first, then insert or update. An id that SQLite chooses is still -1 in such a trigger.
 *
 * No trigger that can fire for an insert of the MCP server reads a table `chat_*`, because that connection cannot read them.
 * SQLite itself does: it looks in the tables that refer to `approval_requests` or `drafts`. For that connection the authorizer
 * (`chat-guard.ts`) answers these reads with nothing instead of refusing the whole statement.
 */
export const up = `
DROP TRIGGER approval_decisions_insert;
DROP TRIGGER approval_decisions_no_delete;
DROP TRIGGER operations_insert;

${rebuilt('approval_requests', 'approval_requests', [MOVE, ["('cli','mcp','daemon')", "('cli','mcp','daemon','chat')"]])}, WITHOUT ROWID;
INSERT INTO approval_requests_new (${REQUEST}) SELECT ${REQUEST} FROM approval_requests;
DROP TABLE approval_requests;
ALTER TABLE approval_requests_new RENAME TO approval_requests;
${index('approval_requests_account')}
${trigger('approval_requests_insert')}
${trigger('approval_requests_no_update')}
${trigger('approval_requests_no_delete')}
${trigger('approval_requests_attachments', attachments)}
${trigger('approval_decisions_insert')}
${trigger('approval_decisions_no_delete')}

${rebuilt('operations', 'operations', [MOVE])};
INSERT INTO operations_new (${OPERATION}) SELECT ${OPERATION} FROM operations ORDER BY id;
${keepSequence('operations')}
DROP TABLE operations;
ALTER TABLE operations_new RENAME TO operations;
${index('operations_approval')}
${index('operations_dedup')}
${index('operations_open')}
${trigger('operations_insert')}
${trigger('operations_update')}
${trigger('operations_no_delete')}

${rebuilt('audit_log', 'audit_log_new', [["('daemon','cli','mcp')", "('daemon','cli','mcp','chat')"]])};
INSERT INTO audit_log_new (${AUDIT}) SELECT ${AUDIT} FROM audit_log ORDER BY id;
${keepSequence('audit_log')}
DROP TABLE audit_log;
ALTER TABLE audit_log_new RENAME TO audit_log;
${trigger('audit_log_no_update')}
${trigger('audit_log_no_delete')}
${trigger('audit_log_order')}
${trigger('audit_log_last')}

-- A draft and a revision that came from a chat. Both are shown with the origin 'chat'.
ALTER TABLE drafts ADD COLUMN via_chat INTEGER NOT NULL DEFAULT 0 CHECK (via_chat = 0 OR (via_chat = 1 AND created_by = 'cli'));
-- The recipients that the user typed in the chat. Any other one that is not of the original was named by a model.
ALTER TABLE drafts ADD COLUMN typed_json TEXT CHECK (typed_json IS NULL OR (via_chat = 1 AND json_type(typed_json) = 'array'));
-- A model wrote something in it with the body or summary of a mail before it, so it can repeat that. An older one counts if it began
-- with notes about a mail that a model wrote out, also when the user has edited the text since.
ALTER TABLE drafts ADD COLUMN has_mail INTEGER NOT NULL DEFAULT 0 CHECK (has_mail IN (0,1));
UPDATE drafts SET has_mail = 1 WHERE source_message_id IS NOT NULL AND intent IS NOT NULL AND engine <> 'template';
CREATE TRIGGER drafts_via_chat BEFORE UPDATE OF via_chat ON drafts WHEN NEW.via_chat <> OLD.via_chat BEGIN SELECT RAISE(ABORT, 'drafts: origin cannot change'); END;
ALTER TABLE instruction_revisions ADD COLUMN via_chat INTEGER NOT NULL DEFAULT 0 CHECK (via_chat = 0 OR (via_chat = 1 AND origin = 'cli'));
-- The user's own word about one message. It goes before the model and the rules.
ALTER TABLE triage_results ADD COLUMN user_category TEXT CHECK (user_category IS NULL
  OR user_category IN ('personal','work','transactional','security_alert','newsletter','promotion','social','spam_suspect','other'));

CREATE TABLE chat_bots (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*'), kind TEXT NOT NULL CHECK (kind IN ('telegram','feishu')),
  -- Null for Telegram.
  host TEXT CHECK (host IN ('feishu.cn','larksuite.com')), credential_ref TEXT NOT NULL UNIQUE REFERENCES credential_refs(ref),
  -- SHA-256 of 'telegram:<bot id>' or 'feishu:<app id>', so that one bot is never run twice.
  identity_sha256 TEXT NOT NULL UNIQUE ${SHA256('identity_sha256')}, bot_name TEXT NOT NULL,
  -- The user id at Telegram, the open_id at Feishu.
  bot_external_id TEXT NOT NULL, content TEXT NOT NULL CHECK (content IN ('metadata','full')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)), enabled_at INTEGER,
  -- Runs, but admits nobody and only records who writes.
  discover INTEGER NOT NULL DEFAULT 0 CHECK (discover IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1), cursor TEXT, cursor_at INTEGER,
  state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','starting','ok','backoff','conflict','auth_failed','credential_missing','credential_unavailable')),
  last_error TEXT, last_ok_at INTEGER,
  -- Messages of strangers that are not in the log yet, and when the log last got their number.
  denied_count INTEGER NOT NULL DEFAULT 0 CHECK (denied_count >= 0), denied_logged_at INTEGER, created_at INTEGER NOT NULL,
  CHECK ((kind = 'telegram') = (host IS NULL)), CHECK (enabled = 0 OR enabled_at IS NOT NULL), CHECK (discover = 0 OR enabled = 1), CHECK ((cursor IS NULL) = (cursor_at IS NULL))
) STRICT, WITHOUT ROWID;
CREATE TRIGGER chat_bots_insert BEFORE INSERT ON chat_bots BEGIN
  SELECT RAISE(ABORT, 'chat_bots: the row exists') WHERE EXISTS (SELECT 1 FROM chat_bots WHERE id = NEW.id OR identity_sha256 = NEW.identity_sha256 OR credential_ref = NEW.credential_ref);
  SELECT RAISE(ABORT, 'chat_bots: a new bot is disabled') WHERE NEW.enabled <> 0;
END;
CREATE TRIGGER chat_bots_identity BEFORE UPDATE OF id, kind, host, credential_ref, identity_sha256, bot_external_id, created_at ON chat_bots
WHEN NEW.id <> OLD.id OR NEW.kind <> OLD.kind OR NEW.host IS NOT OLD.host OR NEW.credential_ref <> OLD.credential_ref OR NEW.identity_sha256 <> OLD.identity_sha256
  OR NEW.bot_external_id <> OLD.bot_external_id OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'chat_bots: identity cannot change'); END;
CREATE TRIGGER chat_bots_revision BEFORE UPDATE OF revision ON chat_bots WHEN NEW.revision < OLD.revision BEGIN SELECT RAISE(ABORT, 'chat_bots: the revision only grows'); END;

CREATE TABLE chat_bot_accounts (
  bot_id TEXT NOT NULL REFERENCES chat_bots(id) ON DELETE CASCADE, account_id TEXT NOT NULL ${ACCOUNT}, position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (bot_id, account_id), UNIQUE (bot_id, position)
) STRICT, WITHOUT ROWID;
CREATE INDEX chat_bot_accounts_account ON chat_bot_accounts(account_id);
CREATE TRIGGER chat_bot_accounts_insert BEFORE INSERT ON chat_bot_accounts WHEN EXISTS (SELECT 1 FROM chat_bot_accounts WHERE bot_id = NEW.bot_id AND (account_id = NEW.account_id OR position = NEW.position))
BEGIN SELECT RAISE(ABORT, 'chat_bot_accounts: the row exists'); END;
CREATE TRIGGER chat_bot_accounts_no_update BEFORE UPDATE ON chat_bot_accounts BEGIN SELECT RAISE(ABORT, 'chat_bot_accounts cannot change'); END;

CREATE TABLE chat_allowed (
  bot_id TEXT NOT NULL REFERENCES chat_bots(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('user','chat')),
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 128), PRIMARY KEY (bot_id, kind, external_id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER chat_allowed_insert BEFORE INSERT ON chat_allowed WHEN EXISTS (SELECT 1 FROM chat_allowed WHERE bot_id = NEW.bot_id AND kind = NEW.kind AND external_id = NEW.external_id)
BEGIN SELECT RAISE(ABORT, 'chat_allowed: the row exists'); END;
CREATE TRIGGER chat_allowed_no_update BEFORE UPDATE ON chat_allowed BEGIN SELECT RAISE(ABORT, 'chat_allowed cannot change'); END;

-- Every change of access, accounts or content makes a new revision, whoever makes it. An open confirmation holds the one that it was made under.
CREATE TRIGGER chat_allowed_added AFTER INSERT ON chat_allowed BEGIN UPDATE chat_bots SET revision = revision + 1 WHERE id = NEW.bot_id; END;
CREATE TRIGGER chat_allowed_removed AFTER DELETE ON chat_allowed BEGIN UPDATE chat_bots SET revision = revision + 1 WHERE id = OLD.bot_id; END;
CREATE TRIGGER chat_bot_accounts_added AFTER INSERT ON chat_bot_accounts BEGIN UPDATE chat_bots SET revision = revision + 1 WHERE id = NEW.bot_id; END;
CREATE TRIGGER chat_bot_accounts_removed AFTER DELETE ON chat_bot_accounts BEGIN UPDATE chat_bots SET revision = revision + 1 WHERE id = OLD.bot_id; END;
-- A bot without an account has nothing to show. This runs after the rows that go with the account are gone.
CREATE TRIGGER accounts_chat_bots AFTER DELETE ON accounts BEGIN
  UPDATE chat_bots SET enabled = 0, discover = 0, state = 'off' WHERE enabled = 1 AND NOT EXISTS (SELECT 1 FROM chat_bot_accounts WHERE bot_id = chat_bots.id);
END;
CREATE TRIGGER chat_bots_changed AFTER UPDATE OF content, enabled, discover ON chat_bots WHEN NEW.content <> OLD.content OR NEW.enabled <> OLD.enabled OR NEW.discover <> OLD.discover
BEGIN UPDATE chat_bots SET revision = revision + 1 WHERE id = NEW.id; END;
CREATE TRIGGER chat_bots_enable BEFORE UPDATE OF enabled, discover ON chat_bots WHEN NEW.enabled = 1 AND NEW.discover = 0 AND (OLD.enabled = 0 OR OLD.discover = 1) BEGIN
  SELECT RAISE(ABORT, 'chat_bots: needs an account, a user and a chat') WHERE NOT EXISTS (SELECT 1 FROM chat_bot_accounts WHERE bot_id = NEW.id)
    OR NOT EXISTS (SELECT 1 FROM chat_allowed WHERE bot_id = NEW.id AND kind = 'user') OR NOT EXISTS (SELECT 1 FROM chat_allowed WHERE bot_id = NEW.id AND kind = 'chat');
END;

-- Who was refused, for chat senders. Ids only.
CREATE TABLE chat_refused_senders (
  bot_id TEXT NOT NULL REFERENCES chat_bots(id) ON DELETE CASCADE, user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 128), chat_id TEXT NOT NULL CHECK (length(chat_id) BETWEEN 1 AND 128),
  chat_type TEXT NOT NULL CHECK (chat_type IN ('private','group')), count INTEGER NOT NULL CHECK (count >= 1), last_at INTEGER NOT NULL, PRIMARY KEY (bot_id, user_id, chat_id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER chat_refused_senders_insert BEFORE INSERT ON chat_refused_senders WHEN EXISTS (SELECT 1 FROM chat_refused_senders WHERE bot_id = NEW.bot_id AND user_id = NEW.user_id AND chat_id = NEW.chat_id)
BEGIN SELECT RAISE(ABORT, 'chat_refused_senders: the row exists'); END;

CREATE TABLE chat_conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES chat_bots(id) ON DELETE CASCADE, chat_id TEXT NOT NULL, user_id TEXT NOT NULL,
  chat_type TEXT NOT NULL CHECK (chat_type IN ('private','group')),
  -- The one that is worked on. Null after its removal.
  account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL, draft_id TEXT REFERENCES drafts(id) ON DELETE SET NULL,
  -- {"next": the number of the next handle, "messages": {"m1": message id, ...}}
  handles_json TEXT NOT NULL DEFAULT '{"next":1,"messages":{}}' CHECK (json_type(handles_json) = 'object'), created_at INTEGER NOT NULL,
  UNIQUE (bot_id, chat_id, user_id)
) STRICT;
CREATE INDEX chat_conversations_account ON chat_conversations(account_id);
CREATE INDEX chat_conversations_draft ON chat_conversations(draft_id);
CREATE TRIGGER chat_conversations_insert BEFORE INSERT ON chat_conversations
WHEN EXISTS (SELECT 1 FROM chat_conversations WHERE id = NEW.id OR (bot_id = NEW.bot_id AND chat_id = NEW.chat_id AND user_id = NEW.user_id))
BEGIN SELECT RAISE(ABORT, 'chat_conversations: the row exists'); END;
CREATE TRIGGER chat_conversations_identity BEFORE UPDATE OF id, bot_id, chat_id, user_id ON chat_conversations
WHEN NEW.id <> OLD.id OR NEW.bot_id <> OLD.bot_id OR NEW.chat_id <> OLD.chat_id OR NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'chat_conversations: identity cannot change'); END;
CREATE TRIGGER chat_conversations_draft_account BEFORE UPDATE OF draft_id, account_id ON chat_conversations
WHEN NEW.draft_id IS NOT NULL AND NEW.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM drafts WHERE id = NEW.draft_id AND account_id = NEW.account_id AND via_chat = 1)
BEGIN SELECT RAISE(ABORT, 'chat_conversations: no such draft of a chat in this account'); END;

CREATE TABLE chat_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES chat_bots(id) ON DELETE CASCADE,
  -- The update_id of Telegram, the message_id of Feishu.
  external_key TEXT NOT NULL CHECK (length(external_key) BETWEEN 1 AND 200), conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  sent_at INTEGER NOT NULL, received_at INTEGER NOT NULL, payload_json TEXT CHECK (payload_json IS NULL OR json_type(payload_json) = 'object'),
  state TEXT NOT NULL CHECK (state IN ('waiting','running','done')), attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- What was written goes as soon as it is dealt with. The key stays, so that it is not dealt with again.
  UNIQUE (bot_id, external_key), CHECK ((state = 'done') = (payload_json IS NULL))
) STRICT;
CREATE INDEX chat_inbox_open ON chat_inbox(conversation_id, state) WHERE state IN ('waiting','running');
CREATE TRIGGER chat_inbox_insert BEFORE INSERT ON chat_inbox BEGIN
  SELECT RAISE(ABORT, 'chat_inbox: the row exists') WHERE EXISTS (SELECT 1 FROM chat_inbox WHERE id = NEW.id OR (bot_id = NEW.bot_id AND external_key = NEW.external_key));
  SELECT RAISE(ABORT, 'chat_inbox: conversation of another bot') WHERE NOT EXISTS (SELECT 1 FROM chat_conversations WHERE id = NEW.conversation_id AND bot_id = NEW.bot_id);
  -- The last line of defense for the list of who may speak.
  SELECT RAISE(ABORT, 'chat_inbox: the sender is not allowed') WHERE NOT EXISTS (SELECT 1 FROM chat_conversations c JOIN chat_bots b ON b.id = c.bot_id AND b.enabled = 1 AND b.discover = 0
    JOIN chat_allowed u ON u.bot_id = c.bot_id AND u.kind = 'user' AND u.external_id = c.user_id JOIN chat_allowed t ON t.bot_id = c.bot_id AND t.kind = 'chat' AND t.external_id = c.chat_id
    WHERE c.id = NEW.conversation_id);
END;
CREATE TRIGGER chat_inbox_update BEFORE UPDATE ON chat_inbox BEGIN
  SELECT RAISE(ABORT, 'chat_inbox: done is final') WHERE OLD.state = 'done';
  SELECT RAISE(ABORT, 'chat_inbox: identity cannot change') WHERE NEW.id <> OLD.id OR NEW.bot_id <> OLD.bot_id OR NEW.external_key <> OLD.external_key OR NEW.conversation_id <> OLD.conversation_id
    OR NEW.sent_at <> OLD.sent_at OR NEW.received_at <> OLD.received_at;
END;

CREATE TABLE chat_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE, account_id TEXT NOT NULL ${ACCOUNT},
  at INTEGER NOT NULL, role TEXT NOT NULL CHECK (role IN ('user','bot','tool')), text TEXT NOT NULL,
  -- Holds a body or summary of a mail, or may repeat one.
  has_mail INTEGER NOT NULL CHECK (has_mail IN (0,1)),
  -- Exactly what the listed user wrote, nothing forwarded or quoted.
  is_typed INTEGER NOT NULL CHECK (is_typed IN (0,1)), CHECK (is_typed = 0 OR (role = 'user' AND has_mail = 0))
) STRICT;
CREATE INDEX chat_entries_conversation ON chat_entries(conversation_id, account_id, id);
CREATE INDEX chat_entries_account ON chat_entries(account_id);
CREATE TRIGGER chat_entries_insert BEFORE INSERT ON chat_entries BEGIN
  SELECT RAISE(ABORT, 'chat_entries: the row exists') WHERE EXISTS (SELECT 1 FROM chat_entries WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'chat_entries: the bot does not have this account') WHERE NOT EXISTS (SELECT 1 FROM chat_conversations c JOIN chat_bot_accounts a ON a.bot_id = c.bot_id WHERE c.id = NEW.conversation_id AND a.account_id = NEW.account_id);
END;
CREATE TRIGGER chat_entries_no_update BEFORE UPDATE ON chat_entries BEGIN SELECT RAISE(ABORT, 'chat_entries cannot change'); END;

CREATE TABLE chat_confirmations (
  id TEXT PRIMARY KEY CHECK (length(id) = 36), conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  -- Null exactly for the instructions, which belong to no account.
  account_id TEXT ${ACCOUNT}, bot_revision INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('request','batch','instructions','category','section','rule_add','rule_enable','rule_disable','rule_remove')),
  content_json TEXT NOT NULL CHECK (json_type(content_json) = 'object'), sha256 TEXT NOT NULL ${SHA256('sha256')}, preview_sha256 TEXT NOT NULL ${SHA256('preview_sha256')},
  draft_id TEXT, draft_revision INTEGER, state TEXT NOT NULL CHECK (state IN ('preparing','waiting','accepted','finished','ended')), reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5), created_at INTEGER NOT NULL,
  -- When the last part of the preview had arrived, and how long the code is valid from then on.
  shown_at INTEGER, expires_at INTEGER,
  -- When the code came or the confirmation ended, and the message with the code.
  decided_at INTEGER, inbox_id INTEGER,
  CHECK ((kind = 'instructions') = (account_id IS NULL)), CHECK ((draft_id IS NULL) = (draft_revision IS NULL)), CHECK ((shown_at IS NULL) = (expires_at IS NULL)),
  CHECK (state NOT IN ('waiting','accepted','finished') OR shown_at IS NOT NULL), CHECK (state <> 'preparing' OR shown_at IS NULL),
  CHECK (state NOT IN ('accepted','finished') OR inbox_id IS NOT NULL), CHECK (state NOT IN ('preparing','waiting') OR inbox_id IS NULL),
  CHECK ((state IN ('preparing','waiting')) = (decided_at IS NULL)),
  CHECK (CASE state WHEN 'finished' THEN reason IS NOT NULL AND reason IN ('done','partial','failed','unknown')
    WHEN 'ended' THEN reason IS NOT NULL AND reason IN ('rejected','expired','superseded','changed','attempts','revoked','not_shown','interrupted','withdrawn','terminal') ELSE reason IS NULL END),
  CHECK (inbox_id IS NULL OR state IN ('accepted','finished') OR reason = 'interrupted')
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX chat_confirmations_open ON chat_confirmations(conversation_id) WHERE state IN ('preparing','waiting');
CREATE UNIQUE INDEX chat_confirmations_inbox ON chat_confirmations(inbox_id) WHERE inbox_id IS NOT NULL;
CREATE INDEX chat_confirmations_conversation ON chat_confirmations(conversation_id, created_at);
CREATE INDEX chat_confirmations_account ON chat_confirmations(account_id);
CREATE TRIGGER chat_confirmations_insert BEFORE INSERT ON chat_confirmations BEGIN
  SELECT RAISE(ABORT, 'chat_confirmations: the row exists') WHERE EXISTS (SELECT 1 FROM chat_confirmations c WHERE c.id = NEW.id OR (c.conversation_id = NEW.conversation_id AND c.state IN ('preparing','waiting')));
  SELECT RAISE(ABORT, 'chat_confirmations: one begins as preparing') WHERE NEW.state <> 'preparing' OR NEW.attempts <> 0;
  SELECT RAISE(ABORT, 'chat_confirmations: not of this revision of the bot') WHERE NOT EXISTS (SELECT 1 FROM chat_conversations c JOIN chat_bots b ON b.id = c.bot_id WHERE c.id = NEW.conversation_id AND b.revision = NEW.bot_revision);
  SELECT RAISE(ABORT, 'chat_confirmations: the bot does not have this account') WHERE NEW.account_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM chat_conversations c JOIN chat_bot_accounts a ON a.bot_id = c.bot_id WHERE c.id = NEW.conversation_id AND a.account_id = NEW.account_id);
END;
CREATE TRIGGER chat_confirmations_update BEFORE UPDATE ON chat_confirmations BEGIN
  SELECT RAISE(ABORT, 'chat_confirmations: the end is final') WHERE OLD.state IN ('finished','ended');
  SELECT RAISE(ABORT, 'chat_confirmations: content cannot change') WHERE NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.account_id IS NOT OLD.account_id OR NEW.bot_revision <> OLD.bot_revision
    OR NEW.kind <> OLD.kind OR NEW.content_json <> OLD.content_json OR NEW.sha256 <> OLD.sha256 OR NEW.preview_sha256 <> OLD.preview_sha256
    OR NEW.draft_id IS NOT OLD.draft_id OR NEW.draft_revision IS NOT OLD.draft_revision OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'chat_confirmations: no such step') WHERE NEW.state <> OLD.state AND NOT CASE OLD.state WHEN 'preparing' THEN NEW.state IN ('waiting','ended')
    WHEN 'waiting' THEN NEW.state IN ('accepted','ended') ELSE NEW.state = 'finished' OR (NEW.state = 'ended' AND NEW.reason = 'interrupted') END;
  SELECT RAISE(ABORT, 'chat_confirmations: the time is set once') WHERE OLD.shown_at IS NOT NULL AND (NEW.shown_at IS NOT OLD.shown_at OR NEW.expires_at IS NOT OLD.expires_at);
  SELECT RAISE(ABORT, 'chat_confirmations: attempts only grow') WHERE NEW.attempts < OLD.attempts;
  SELECT RAISE(ABORT, 'chat_confirmations: the answer is set once') WHERE OLD.inbox_id IS NOT NULL AND NEW.inbox_id IS NOT OLD.inbox_id;
  SELECT RAISE(ABORT, 'chat_confirmations: no such answer in this conversation') WHERE OLD.inbox_id IS NULL AND NEW.inbox_id IS NOT NULL
    AND (NOT EXISTS (SELECT 1 FROM chat_inbox WHERE id = NEW.inbox_id AND conversation_id = NEW.conversation_id) OR EXISTS (SELECT 1 FROM chat_confirmations WHERE inbox_id = NEW.inbox_id AND id <> NEW.id));
  -- A code counts only while the bot runs with the settings under which it was shown.
  SELECT RAISE(ABORT, 'chat_confirmations: not of this revision of the bot') WHERE OLD.state = 'waiting' AND NEW.state = 'accepted'
    AND NOT EXISTS (SELECT 1 FROM chat_conversations c JOIN chat_bots b ON b.id = c.bot_id WHERE c.id = NEW.conversation_id AND b.revision = NEW.bot_revision AND b.enabled = 1 AND b.discover = 0);
END;
CREATE TRIGGER chat_confirmations_no_delete BEFORE DELETE ON chat_confirmations WHEN OLD.state NOT IN ('finished','ended')
  AND EXISTS (SELECT 1 FROM chat_conversations WHERE id = OLD.conversation_id) AND (OLD.account_id IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE id = OLD.account_id))
BEGIN SELECT RAISE(ABORT, 'chat_confirmations: an open one has to end first'); END;

CREATE TABLE chat_confirmation_requests (
  confirmation_id TEXT NOT NULL REFERENCES chat_confirmations(id) ON DELETE CASCADE, position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9),
  request_id TEXT NOT NULL UNIQUE REFERENCES approval_requests(id) ON DELETE CASCADE, PRIMARY KEY (confirmation_id, position)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER chat_confirmation_requests_insert BEFORE INSERT ON chat_confirmation_requests BEGIN
  SELECT RAISE(ABORT, 'chat_confirmation_requests: the row exists') WHERE EXISTS (SELECT 1 FROM chat_confirmation_requests WHERE request_id = NEW.request_id OR (confirmation_id = NEW.confirmation_id AND position = NEW.position));
  SELECT RAISE(ABORT, 'chat_confirmation_requests: no such request of a chat in this account') WHERE NOT EXISTS (
    SELECT 1 FROM chat_confirmations c JOIN approval_requests r ON r.account_id = c.account_id WHERE c.id = NEW.confirmation_id AND c.state = 'preparing' AND c.kind IN ('request','batch')
      AND r.id = NEW.request_id AND r.actor = 'chat');
END;
CREATE TRIGGER chat_confirmation_requests_no_update BEFORE UPDATE ON chat_confirmation_requests BEGIN SELECT RAISE(ABORT, 'chat_confirmation_requests cannot change'); END;
CREATE TRIGGER chat_confirmation_requests_no_delete BEFORE DELETE ON chat_confirmation_requests
WHEN EXISTS (SELECT 1 FROM chat_confirmations WHERE id = OLD.confirmation_id) AND EXISTS (SELECT 1 FROM approval_requests WHERE id = OLD.request_id)
BEGIN SELECT RAISE(ABORT, 'chat_confirmation_requests go with their confirmation only'); END;
-- What waits for a code in a chat cannot be approved in another way. The terminal ends the confirmation first.
CREATE TRIGGER approval_decisions_confirmation BEFORE INSERT ON approval_decisions WHEN NEW.decision = 'approved' AND EXISTS (
  SELECT 1 FROM chat_confirmation_requests q JOIN chat_confirmations c ON c.id = q.confirmation_id WHERE q.request_id = NEW.request_id AND c.state IN ('preparing','waiting'))
BEGIN SELECT RAISE(ABORT, 'approval_decisions: the request waits for its confirmation'); END;

CREATE TABLE chat_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE, account_id TEXT NOT NULL ${ACCOUNT},
  file_id INTEGER NOT NULL REFERENCES attachment_files(id), created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX chat_files_conversation ON chat_files(conversation_id, account_id);
CREATE INDEX chat_files_file ON chat_files(file_id);
CREATE INDEX chat_files_account ON chat_files(account_id);
CREATE TRIGGER chat_files_insert BEFORE INSERT ON chat_files BEGIN
  SELECT RAISE(ABORT, 'chat_files: the row exists') WHERE EXISTS (SELECT 1 FROM chat_files WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'chat_files: no such file in this account') WHERE NOT EXISTS (SELECT 1 FROM attachment_files WHERE id = NEW.file_id AND account_id = NEW.account_id AND origin = 'file');
  SELECT RAISE(ABORT, 'chat_files: the bot does not have this account') WHERE NOT EXISTS (SELECT 1 FROM chat_conversations c JOIN chat_bot_accounts a ON a.bot_id = c.bot_id WHERE c.id = NEW.conversation_id AND a.account_id = NEW.account_id);
END;
CREATE TRIGGER chat_files_no_update BEFORE UPDATE ON chat_files BEGIN SELECT RAISE(ABORT, 'chat_files cannot change'); END;

-- What the program has to say. Never holds text of a mail.
CREATE TABLE chat_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  confirmation_id TEXT REFERENCES chat_confirmations(id) ON DELETE CASCADE, text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 8000),
  state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','failed')), attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), not_before INTEGER, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX chat_outbox_open ON chat_outbox(conversation_id, state) WHERE state IN ('pending','sending');
CREATE INDEX chat_outbox_confirmation ON chat_outbox(confirmation_id);
CREATE TRIGGER chat_outbox_insert BEFORE INSERT ON chat_outbox BEGIN
  SELECT RAISE(ABORT, 'chat_outbox: the row exists') WHERE EXISTS (SELECT 1 FROM chat_outbox WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'chat_outbox: confirmation of another conversation') WHERE NEW.confirmation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM chat_confirmations WHERE id = NEW.confirmation_id AND conversation_id = NEW.conversation_id);
END;
CREATE TRIGGER chat_outbox_update BEFORE UPDATE ON chat_outbox BEGIN
  SELECT RAISE(ABORT, 'chat_outbox: the end is final') WHERE OLD.state IN ('sent','failed');
  SELECT RAISE(ABORT, 'chat_outbox: identity cannot change') WHERE NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.confirmation_id IS NOT OLD.confirmation_id
    OR NEW.text <> OLD.text OR NEW.created_at <> OLD.created_at;
END;
`;
