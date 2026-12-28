import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { payloadHash } from '../../src/approval/hash.ts';
import { writeAudit } from '../../src/storage/audit.ts';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import type { Phase1Home } from './phase1-home.ts';
import { createPhase3Home, type Phase3Options } from './phase3-home.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export const PHASE4 = {
  /** A Markdown draft of the user with one file. */
  draft: '00000000-0000-4000-8000-000000000041',
  /** An open request of the user to send it. Its hash covers the HTML part and the file. */
  request: '00000000-0000-4000-8000-000000000042',
  /** The subject of the mail for which an operation of a rule waits for another attempt. */
  ruleOperationMessage: 'phase one original',
  file: { name: 'plan.txt', type: 'text/plain', bytes: 'The plan of phase four.\n' },
  instructions: ['# First\n', '# Second\nWrite short answers.\n'],
  schedule: 'morning',
  /** Of the bytes that the open request sends. */
  requestMimeSha256: '2f9df9b0b9a9c112d7ed14ccdc5aaa71083530e1911d4044b462f6c1c818c8b0',
  text: 'Hello **Bob**', plain: 'Hello Bob', html: '<!DOCTYPE html>\n<html><head><meta charset="utf-8"></head><body>\n<p>Hello <strong>Bob</strong></p>\n</body></html>\n',
} as const;

/**
 * A home as a used Phase 4A leaves it, made with the migrations of Phases 1 to 4 alone: the one of `createPhase3Home`
 * after the upgrade, with two revisions of the instructions, a schedule with a run that was missed and one by hand that
 * waits, a Markdown draft with a stored file and an open request for it, and an operation of a rule that waits.
 */
export function createPhase4Home(options: Phase3Options): Phase1Home {
  const { home, now } = options;
  const { connect } = createPhase3Home(options);
  const at = now.getTime();
  const db = new DatabaseSync(join(home, 'mailtrix.db'), { timeout: 2000 });
  db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  db.exec(MIGRATIONS[3]!.sql);
  db.exec('PRAGMA user_version=4; COMMIT; BEGIN IMMEDIATE');
  const run = (sql: string, ...values: (string | number | null)[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);

  for (const [index, text] of PHASE4.instructions.entries()) {
    const revision = run('INSERT INTO instruction_revisions (sha256, content, bytes, origin, created_at) VALUES (?, ?, ?, ?, ?)', sha256(text), text, Buffer.byteLength(text), index === 0 ? 'cli' : 'edit', at - (60 - index) * MINUTE);
    writeAudit(db, { at: at - (60 - index) * MINUTE, actor: 'cli', event: 'instructions.changed', detail: { revision, origin: index === 0 ? 'cli' : 'edit', bytes: Buffer.byteLength(text), sha256: sha256(text) } });
  }
  writeFileSync(join(home, 'MAILTRIX.md'), PHASE4.instructions[1], { mode: 0o600 });

  const definition = JSON.stringify({ title: 'Morning', kind: 'briefing', prompt: null, cron: '0 8 * * *', timezone: 'UTC', account_ids: ['primary'], channel_ids: ['native'], options: {} });
  run(`INSERT INTO schedules (id, title, kind, cron, timezone, account_ids, channel_ids, catch_up, enabled, cursor_at, created_at, updated_at)
    VALUES (?, 'Morning', 'briefing', '0 8 * * *', 'UTC', '["primary"]', '["native"]', 'latest', 1, ?, ?, ?)`, PHASE4.schedule, at - 4 * 60 * MINUTE, at - DAY, at - DAY);
  run(`INSERT INTO schedule_runs (schedule_id, slot, trigger, state, reason, schedule_json, created_at, finished_at) VALUES (?, ?, 'cron', 'skipped', 'missed', ?, ?, ?)`, PHASE4.schedule, at - 4 * 60 * MINUTE, definition, at - 4 * 60 * MINUTE, at - 4 * 60 * MINUTE);
  run(`INSERT INTO schedule_runs (schedule_id, trigger, state, schedule_json, created_at) VALUES (?, 'manual', 'pending', ?, ?)`, PHASE4.schedule, definition, at - MINUTE);
  writeAudit(db, { at: at - DAY, actor: 'cli', event: 'schedule.changed', detail: { schedule: PHASE4.schedule, action: 'added' } });

  const { file } = PHASE4;
  const digest = sha256(file.bytes);
  mkdirSync(join(home, 'attachments'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'attachments', digest), file.bytes, { mode: 0o600 });
  const fileId = run("INSERT INTO attachment_files (account_id, sha256, filename, mime_type, size, origin, created_at) VALUES ('primary', ?, ?, ?, ?, 'file', ?)", digest, file.name, file.type, file.bytes.length, at - 3 * MINUTE);
  run(`INSERT INTO drafts (id, account_id, kind, state, revision, save_to, to_json, cc_json, subject, body_text, include_quote, engine, created_by, body_format, attachments_state, created_at, updated_at)
    VALUES (?, 'primary', 'new', 'ready', 2, 'local', '["bob@example.test"]', '[]', 'phase four', ?, 0, 'given', 'cli', 'markdown', 'none', ?, ?)`, PHASE4.draft, PHASE4.text, at - 3 * MINUTE, at - 3 * MINUTE);
  run('INSERT INTO draft_attachments (draft_id, position, file_id) VALUES (?, 0, ?)', PHASE4.draft, fileId);
  run("UPDATE drafts SET attachments_state = 'ready' WHERE id = ?", PHASE4.draft);
  writeAudit(db, { at: at - 3 * MINUTE, actor: 'cli', event: 'draft.created', accountId: 'primary', detail: { kind: 'new', draft: PHASE4.draft, recipients: 1, save_to: 'local' } });
  const row = {
    id: PHASE4.request, account_id: 'primary', action: 'send', actor: 'cli', target_message_id: null, target_key: null,
    recipients_json: '[{"address":"bob@example.test","field":"to","origin":"user"}]', subject: 'phase four',
    content_json: JSON.stringify({
      from: 'user@example.test', text: PHASE4.plain, body_format: 'markdown', html: PHASE4.html, attachments: [{ sha256: digest, filename: file.name, mime_type: file.type, size: file.bytes.length, origin: 'file', source_position: null }],
      message_id: '<p4-request@example.test>', date: at - 2 * MINUTE, in_reply_to: null, references: [], thread: null, draft_id: PHASE4.draft, draft_revision: 2, draft_kind: 'new', engine: 'given', author: 'cli', sent_copy: 'append', sent_folder: 'Sent', warnings: [],
    }),
    created_at: at - 2 * MINUTE, expires_at: at - 2 * MINUTE + DAY,
  };
  const hash = payloadHash(row);
  run(`INSERT INTO approval_requests (id, account_id, action, actor, target_message_id, target_key, recipients_json, subject, content_json, created_at, expires_at, payload_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.account_id, row.action, row.actor, row.target_message_id, row.target_key, row.recipients_json, row.subject, row.content_json, row.created_at, row.expires_at, hash);
  writeAudit(db, { at: row.created_at, actor: 'cli', event: 'approval.requested', accountId: 'primary', approvalId: row.id, detail: { kind: 'send', payload_sha256: hash, recipients: 1, draft: PHASE4.draft } });

  const source = db.prepare(`SELECT m.id, b.path AS mailbox_path, l.uid, e.uid_validity FROM messages m JOIN message_locations l ON l.message_id = m.id AND l.removed_at IS NULL
    JOIN mailbox_epochs e ON e.id = l.epoch_id JOIN mailboxes b ON b.id = e.mailbox_id WHERE m.subject = ? ORDER BY b.path <> 'INBOX' LIMIT 1`).get(PHASE4.ruleOperationMessage)!;
  const rule = db.prepare("SELECT id, authorization FROM rules WHERE name = 'Label'").get()!;
  const operation = run(`INSERT INTO operations (account_id, kind, rule_id, rule_authorization, message_id, params_json, dedup_key, state, attempts, not_before, created_at) VALUES ('primary', 'label', ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
    Number(rule['id']), String(rule['authorization']), Number(source['id']), JSON.stringify({ target: { provider: 'imap', locations: [{ mailbox: String(source['mailbox_path']), uidValidity: String(source['uid_validity']), uid: Number(source['uid']) }], destination: null }, label: 'Later' }),
    `rule:label:${Number(source['id'])}`, at - MINUTE, at - 5 * MINUTE);
  writeAudit(db, { at: at - 5 * MINUTE, actor: 'daemon', event: 'operation.queued', accountId: 'primary', messageId: Number(source['id']), detail: { kind: 'label', operation, rule: Number(rule['id']) } });
  db.exec('COMMIT');

  const names = db.prepare("SELECT name FROM pragma_table_list WHERE type = 'table' AND schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const tables = Object.fromEntries(names.map(({ name }) => [String(name), db.prepare(`SELECT * FROM "${String(name)}"`).all().map((one) => ({ ...one }))]));
  db.close();
  return { connect, tables };
}
