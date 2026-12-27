const SHA256 = (column: string) => `CHECK (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;
/** A list of strings, or of whole numbers, that is not empty. `CASE` keeps the functions away from text that is no JSON. */
const LIST = (column: string) => `CASE WHEN json_valid(${column}) THEN json_type(${column}) = 'array' ELSE 0 END`;
/** What a revision keeps at least: `LIMITS.instructionRevisionsKept`. */
const REVISIONS_KEPT = 50;

/**
 * Additive: no table is rebuilt and no row changes, so a request, a queued save and a notification of Phase 3 mean what
 * they meant.
 *
 * As in migration 0003, every new table refuses an insert that meets an existing row through any unique key, because
 * `INSERT OR REPLACE` removes the row that it replaces without a delete trigger. The trigger runs before SQLite looks at
 * the conflict, so `ON CONFLICT` cannot be used on these tables either: look first, then insert or update. An id that
 * SQLite chooses is still -1 in the trigger.
 */
export const up = `
ALTER TABLE drafts ADD COLUMN body_format TEXT NOT NULL DEFAULT 'plain' CHECK (body_format IN ('plain','markdown'));
-- 'none', 'all', or the places of the wanted attachments as in attachments.position.
ALTER TABLE drafts ADD COLUMN attach_original TEXT NOT NULL DEFAULT 'none' CHECK (attach_original IN ('none','all') OR ${LIST('attach_original')});
ALTER TABLE drafts ADD COLUMN attachments_state TEXT NOT NULL DEFAULT 'none' CHECK (attachments_state IN ('none','wanted','ready','failed'));
ALTER TABLE drafts ADD COLUMN attachments_error TEXT CHECK (attachments_error IS NULL OR attachments_state = 'failed');
-- Of the fetching alone. drafts.starts belongs to the text.
ALTER TABLE drafts ADD COLUMN attachments_attempts INTEGER NOT NULL DEFAULT 0 CHECK (attachments_attempts >= 0);
ALTER TABLE drafts ADD COLUMN attachments_not_before INTEGER;
ALTER TABLE triage_results ADD COLUMN notify_suppressed INTEGER NOT NULL DEFAULT 0 CHECK (notify_suppressed IN (0,1));

-- The only proof that an account may send certain bytes under a certain name. The digest alone gives no right to them.
CREATE TABLE attachment_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL ${SHA256('sha256')}, filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 200), mime_type TEXT NOT NULL CHECK (length(mime_type) BETWEEN 3 AND 255),
  size INTEGER NOT NULL CHECK (size >= 0), origin TEXT NOT NULL CHECK (origin IN ('file','original')), created_at INTEGER NOT NULL,
  UNIQUE (account_id, sha256, filename, mime_type, origin)
) STRICT;
CREATE INDEX attachment_files_digest ON attachment_files(sha256);
CREATE TRIGGER attachment_files_insert BEFORE INSERT ON attachment_files BEGIN
  SELECT RAISE(ABORT, 'attachment_files: the row exists') WHERE EXISTS (SELECT 1 FROM attachment_files f WHERE f.id = NEW.id
    OR (f.account_id = NEW.account_id AND f.sha256 = NEW.sha256 AND f.filename = NEW.filename AND f.mime_type = NEW.mime_type AND f.origin = NEW.origin));
END;
CREATE TRIGGER attachment_files_no_update BEFORE UPDATE ON attachment_files BEGIN SELECT RAISE(ABORT, 'attachment_files cannot change'); END;

CREATE TABLE draft_attachments (
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE, position INTEGER NOT NULL CHECK (position >= 0),
  file_id INTEGER NOT NULL REFERENCES attachment_files(id), source_position INTEGER CHECK (source_position >= 0), PRIMARY KEY (draft_id, position)
) STRICT, WITHOUT ROWID;
CREATE INDEX draft_attachments_file ON draft_attachments(file_id);
CREATE TRIGGER draft_attachments_insert BEFORE INSERT ON draft_attachments BEGIN
  SELECT RAISE(ABORT, 'draft_attachments: the row exists') WHERE EXISTS (SELECT 1 FROM draft_attachments WHERE draft_id = NEW.draft_id AND position = NEW.position);
  SELECT RAISE(ABORT, 'draft_attachments: no such file for this draft') WHERE NOT EXISTS (
    SELECT 1 FROM drafts d JOIN attachment_files f ON f.account_id = d.account_id WHERE d.id = NEW.draft_id AND f.id = NEW.file_id AND d.state <> 'discarded'
      AND (f.origin = 'file') = (NEW.source_position IS NULL) AND (f.origin = 'file' OR d.kind = 'forward'));
END;
CREATE TRIGGER draft_attachments_no_update BEFORE UPDATE ON draft_attachments BEGIN SELECT RAISE(ABORT, 'draft_attachments cannot change'); END;

CREATE TRIGGER drafts_attachments_insert BEFORE INSERT ON drafts BEGIN
  SELECT RAISE(ABORT, 'drafts: only a forward has attachments of an original') WHERE NEW.kind <> 'forward' AND (NEW.attach_original <> 'none' OR NEW.attachments_state <> 'none');
  SELECT RAISE(ABORT, 'drafts: nothing was selected') WHERE NEW.attachments_state <> 'none' AND NEW.attach_original = 'none';
END;
CREATE TRIGGER drafts_attachments_update BEFORE UPDATE OF attach_original, attachments_state ON drafts BEGIN
  SELECT RAISE(ABORT, 'drafts: only a forward has attachments of an original') WHERE NEW.kind <> 'forward' AND NEW.attach_original <> 'none';
  SELECT RAISE(ABORT, 'drafts: nothing was selected') WHERE NEW.attachments_state <> 'none' AND NEW.attach_original = 'none'
    AND NOT (NEW.attachments_state = 'ready' AND EXISTS (SELECT 1 FROM draft_attachments WHERE draft_id = NEW.id));
END;
-- A discarded draft holds no file.
CREATE TRIGGER drafts_discarded AFTER UPDATE OF state ON drafts WHEN NEW.state = 'discarded' AND OLD.state <> 'discarded' BEGIN
  DELETE FROM draft_attachments WHERE draft_id = NEW.id;
  UPDATE drafts SET attachments_state = 'none', attachments_error = NULL, attachments_not_before = NULL WHERE id = NEW.id;
END;

-- Also for the connection of the MCP server, which cannot add a file. A name that JSON repeats is caught when the request is read.
CREATE TRIGGER approval_requests_attachments BEFORE INSERT ON approval_requests WHEN json_type(NEW.content_json, '$.attachments') IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'approval_requests: only a message has attachments') WHERE NEW.action NOT IN ('send','forward') OR json_type(NEW.content_json, '$.attachments') <> 'array';
  SELECT RAISE(ABORT, 'approval_requests: no such file in this account') WHERE EXISTS (SELECT 1 FROM json_each(NEW.content_json, '$.attachments') a
    WHERE a.type <> 'object' OR NOT EXISTS (SELECT 1 FROM attachment_files f WHERE f.account_id = NEW.account_id AND f.sha256 = json_extract(a.value, '$.sha256')
      AND f.filename = json_extract(a.value, '$.filename') AND f.mime_type = json_extract(a.value, '$.mime_type') AND f.size = json_extract(a.value, '$.size') AND f.origin = json_extract(a.value, '$.origin')));
END;

CREATE TABLE instruction_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sha256 TEXT NOT NULL ${SHA256('sha256')}, content TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes = length(CAST(content AS BLOB)) AND bytes <= 16384),
  origin TEXT NOT NULL CHECK (origin IN ('default','cli','edit','external','rollback')), restored_from INTEGER, created_at INTEGER NOT NULL,
  CHECK ((origin = 'rollback') = (restored_from IS NOT NULL))
) STRICT;
CREATE TRIGGER instruction_revisions_insert BEFORE INSERT ON instruction_revisions WHEN NEW.id <> -1 AND NEW.id <= (SELECT max(id) FROM instruction_revisions)
BEGIN SELECT RAISE(ABORT, 'instruction_revisions: only newer ones can be added'); END;
CREATE TRIGGER instruction_revisions_last AFTER INSERT ON instruction_revisions WHEN NEW.id < 1 OR NEW.id <> (SELECT max(id) FROM instruction_revisions)
BEGIN SELECT RAISE(ABORT, 'instruction_revisions: only newer ones can be added'); END;
CREATE TRIGGER instruction_revisions_no_update BEFORE UPDATE ON instruction_revisions BEGIN SELECT RAISE(ABORT, 'instruction_revisions cannot change'); END;
CREATE TRIGGER instruction_revisions_keep BEFORE DELETE ON instruction_revisions WHEN (SELECT count(*) FROM instruction_revisions WHERE id > OLD.id) < ${REVISIONS_KEPT}
BEGIN SELECT RAISE(ABORT, 'instruction_revisions: the newest ones stay'); END;

CREATE TABLE schedules (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*'), title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK (kind IN ('briefing','followups','digest','custom')), cron TEXT NOT NULL,
  -- Null: that of the computer.
  timezone TEXT, prompt TEXT CHECK (length(prompt) BETWEEN 1 AND 4000),
  -- Null: every account. An empty list never means all, so it only stands in a schedule that is disabled.
  account_ids TEXT CHECK (account_ids IS NULL OR json_type(account_ids) = 'array'), channel_ids TEXT NOT NULL CHECK (json_type(channel_ids) = 'array'),
  options_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(options_json) = 'object'), catch_up TEXT NOT NULL CHECK (catch_up IN ('latest','skip')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  -- The newest time that was dealt with.
  cursor_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK (kind <> 'custom' OR prompt IS NOT NULL),
  CHECK (enabled = 0 OR (json_array_length(channel_ids) > 0 AND (account_ids IS NULL OR json_array_length(account_ids) > 0)))
) STRICT, WITHOUT ROWID;
CREATE TRIGGER schedules_insert BEFORE INSERT ON schedules WHEN EXISTS (SELECT 1 FROM schedules WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'schedules: the row exists'); END;
CREATE TRIGGER schedules_identity BEFORE UPDATE OF id, created_at ON schedules WHEN NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'schedules: identity cannot change'); END;

CREATE TABLE schedule_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  -- Null exactly for a run by hand.
  slot INTEGER, trigger TEXT NOT NULL CHECK (trigger IN ('cron','catch_up','manual')),
  state TEXT NOT NULL CHECK (state IN ('pending','running','done','skipped','failed')), reason TEXT,
  missed INTEGER NOT NULL DEFAULT 0 CHECK (missed >= 0), attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), claim TEXT, claimed_until INTEGER,
  window_start INTEGER, schedule_json TEXT NOT NULL CHECK (json_type(schedule_json) = 'object'), created_at INTEGER NOT NULL, finished_at INTEGER,
  UNIQUE (schedule_id, slot),
  CHECK ((slot IS NULL) = (trigger = 'manual')), CHECK ((claim IS NULL) = (claimed_until IS NULL)), CHECK ((state = 'running') = (claim IS NOT NULL)),
  CHECK ((state IN ('done','skipped','failed')) = (finished_at IS NOT NULL)),
  CHECK (CASE state WHEN 'skipped' THEN reason IS NOT NULL AND reason IN ('missed','nothing_new','not_noteworthy')
    WHEN 'failed' THEN reason IS NOT NULL AND reason IN ('no_channel','no_account','repeated_crash') ELSE reason IS NULL END)
) STRICT;
CREATE UNIQUE INDEX schedule_runs_by_hand ON schedule_runs(schedule_id) WHERE trigger = 'manual' AND state IN ('pending','running');
CREATE INDEX schedule_runs_open ON schedule_runs(state) WHERE state IN ('pending','running');
CREATE TRIGGER schedule_runs_insert BEFORE INSERT ON schedule_runs BEGIN
  SELECT RAISE(ABORT, 'schedule_runs: the row exists') WHERE EXISTS (SELECT 1 FROM schedule_runs r WHERE r.id = NEW.id OR (r.schedule_id = NEW.schedule_id AND (r.slot = NEW.slot
    OR (r.trigger = 'manual' AND NEW.trigger = 'manual' AND r.state IN ('pending','running') AND NEW.state IN ('pending','running')))));
  SELECT RAISE(ABORT, 'schedule_runs: a run begins as pending, or was missed') WHERE NOT (NEW.state = 'pending' OR (NEW.state = 'skipped' AND NEW.reason = 'missed' AND NEW.trigger <> 'manual'));
END;
CREATE TRIGGER schedule_runs_update BEFORE UPDATE ON schedule_runs BEGIN
  SELECT RAISE(ABORT, 'schedule_runs: the end is final') WHERE OLD.state IN ('done','skipped','failed');
  SELECT RAISE(ABORT, 'schedule_runs: identity cannot change') WHERE NEW.id <> OLD.id OR NEW.schedule_id <> OLD.schedule_id OR NEW.slot IS NOT OLD.slot
    OR NEW.trigger <> OLD.trigger OR NEW.schedule_json <> OLD.schedule_json OR NEW.missed <> OLD.missed OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'schedule_runs: the window is set once') WHERE OLD.window_start IS NOT NULL AND NEW.window_start IS NOT OLD.window_start;
  SELECT RAISE(ABORT, 'schedule_runs: the claim cannot be taken over') WHERE OLD.state = 'running' AND NEW.state = 'running' AND NEW.claim IS NOT OLD.claim;
  SELECT RAISE(ABORT, 'schedule_runs: only a running one ends with a result') WHERE OLD.state = 'pending' AND NEW.state = 'done';
END;

-- How far each schedule has read the mail of each account, by messages.id, which only grows.
CREATE TABLE schedule_coverage (
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  upto_message_id INTEGER NOT NULL CHECK (upto_message_id >= 0), PRIMARY KEY (schedule_id, account_id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER schedule_coverage_insert BEFORE INSERT ON schedule_coverage WHEN EXISTS (SELECT 1 FROM schedule_coverage WHERE schedule_id = NEW.schedule_id AND account_id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'schedule_coverage: the row exists'); END;
CREATE TRIGGER schedule_coverage_update BEFORE UPDATE ON schedule_coverage WHEN NEW.schedule_id <> OLD.schedule_id OR NEW.account_id <> OLD.account_id OR NEW.upto_message_id < OLD.upto_message_id
BEGIN SELECT RAISE(ABORT, 'schedule_coverage only moves forward'); END;

CREATE TABLE schedule_sections (
  run_id INTEGER NOT NULL REFERENCES schedule_runs(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  engine TEXT NOT NULL CHECK (engine IN ('llm','template','none')), fallback_reason TEXT, noteworthy INTEGER NOT NULL CHECK (noteworthy IN (0,1)),
  text TEXT NOT NULL, items_json TEXT NOT NULL CHECK (json_type(items_json) = 'object'), upto_message_id INTEGER NOT NULL CHECK (upto_message_id >= 0),
  PRIMARY KEY (run_id, account_id), CHECK (engine <> 'none' OR (text = '' AND noteworthy = 0))
) STRICT, WITHOUT ROWID;
CREATE INDEX schedule_sections_account ON schedule_sections(account_id);
CREATE TRIGGER schedule_sections_insert BEFORE INSERT ON schedule_sections BEGIN
  SELECT RAISE(ABORT, 'schedule_sections: the row exists') WHERE EXISTS (SELECT 1 FROM schedule_sections WHERE run_id = NEW.run_id AND account_id = NEW.account_id);
  SELECT RAISE(ABORT, 'schedule_sections: the run does not work') WHERE NOT EXISTS (SELECT 1 FROM schedule_runs WHERE id = NEW.run_id AND state = 'running');
END;
CREATE TRIGGER schedule_sections_no_update BEFORE UPDATE ON schedule_sections BEGIN SELECT RAISE(ABORT, 'schedule_sections cannot change'); END;
-- An account that is changed during a run loses its section, also one that is stored already. What it was about stays new.
CREATE TRIGGER accounts_generation_sections AFTER UPDATE OF generation ON accounts WHEN NEW.generation <> OLD.generation BEGIN
  DELETE FROM schedule_sections WHERE account_id = NEW.id AND run_id IN (SELECT id FROM schedule_runs WHERE state IN ('pending','running'));
END;

-- Holds no text: it is made from the sections when the delivery is claimed.
CREATE TABLE schedule_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL REFERENCES schedule_runs(id) ON DELETE CASCADE, channel TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','suppressed','failed')), reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, crash_retried INTEGER NOT NULL DEFAULT 0 CHECK (crash_retried IN (0,1)),
  not_before INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER, UNIQUE (run_id, channel)
) STRICT;
CREATE INDEX schedule_deliveries_open ON schedule_deliveries(channel, state) WHERE state IN ('pending','sending');
CREATE TRIGGER schedule_deliveries_insert BEFORE INSERT ON schedule_deliveries BEGIN
  SELECT RAISE(ABORT, 'schedule_deliveries: the row exists') WHERE EXISTS (SELECT 1 FROM schedule_deliveries WHERE id = NEW.id OR (run_id = NEW.run_id AND channel = NEW.channel));
  SELECT RAISE(ABORT, 'schedule_deliveries: the run is not done') WHERE NEW.state <> 'pending' OR NOT EXISTS (SELECT 1 FROM schedule_runs WHERE id = NEW.run_id AND state = 'done');
END;
CREATE TRIGGER schedule_deliveries_update BEFORE UPDATE ON schedule_deliveries BEGIN
  SELECT RAISE(ABORT, 'schedule_deliveries: the end is final') WHERE OLD.state IN ('sent','suppressed','failed');
  SELECT RAISE(ABORT, 'schedule_deliveries: identity cannot change') WHERE NEW.id <> OLD.id OR NEW.run_id <> OLD.run_id OR NEW.channel <> OLD.channel OR NEW.created_at <> OLD.created_at;
END;
`;
