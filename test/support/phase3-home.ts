import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { payloadHash } from '../../src/approval/hash.ts';
import { writeAudit } from '../../src/storage/audit.ts';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import type { FakeSmtpServer } from './fake-smtp.ts';
import type { Phase1Home } from './phase1-home.ts';
import { createPhase2Home, type Phase2Options } from './phase2-home.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface Phase3Options extends Phase2Options {
  /** Where `primary` sends. Without it the address of its mail server is one that nobody listens on. */
  smtp?: FakeSmtpServer;
}
/** Ids of what waits, and the SHA-256 of the bytes that Phase 3 makes of it at the default test clock. */
export const PHASE3 = {
  /** An open request of an agent to send a reply. */
  request: '00000000-0000-4000-8000-000000000031', requestDraft: '00000000-0000-4000-8000-000000000032',
  /** A draft of the user whose save at the provider waits for the daemon. */
  savedDraft: '00000000-0000-4000-8000-000000000033',
  /** A request that was approved and sent. */
  sentRequest: '00000000-0000-4000-8000-000000000034', sentDraft: '00000000-0000-4000-8000-000000000035',
  ruleAuthorization: '00000000-0000-4000-8000-000000000036',
  requestMimeSha256: '3a216f58ff125f7f2c75f75a777c8cd3c68fc3256d4d7b7744a320463dc30930', savedMimeSha256: '5a964dffb87c282b38e6fa805aac4b99cba14c40ae50d559b8455b27ab3f8262',
} as const;

/**
 * A home as a used Phase 3 leaves it, made with the migrations of Phases 1 to 3 alone: the one of `createPhase2Home` after
 * the upgrade, where `primary` may send. It has an open request, a queued save at the provider, a request that was sent, a
 * notice about the open request that waits, a rule that acts, and a covered audit log. The JSON is as Phase 3 wrote it.
 */
export function createPhase3Home(options: Phase3Options): Phase1Home {
  const { home, server, now, smtp } = options;
  const { connect } = createPhase2Home(options);
  const at = now.getTime();
  for (const [name, use] of [['Sent', '\\Sent'], ['Drafts', '\\Drafts']] as const) server.mailbox(name).specialUse = use;
  const db = new DatabaseSync(join(home, 'mailtrix.db'), { timeout: 2000 });
  db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  db.exec(MIGRATIONS[2]!.sql);
  db.exec('PRAGMA user_version=3; COMMIT; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  const run = (sql: string, ...values: (string | number | null)[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);

  run(`UPDATE accounts SET write_policy = 'gated_send', smtp_host = ?, smtp_port = ?, smtp_tls_mode = 'tls', smtp_username = ?, smtp_trusted_cert_pem = ?, smtp_sent_copy = 'append', folders_json = ? WHERE id = 'primary'`,
    smtp?.host ?? '127.0.0.1', smtp?.port ?? 9, smtp?.user ?? server.user, options.trustedCertPem, '{"sent":{"path":"Sent","origin":"user"},"drafts":{"path":"Drafts","origin":"user"}}');
  const source = db.prepare("SELECT id, content_key FROM messages WHERE subject = 'phase one original'").get()!;
  const messageId = Number(source['id']);

  const draft = (id: string, kind: 'reply' | 'new', to: string, subject: string, body: string, createdBy: 'cli' | 'mcp', saveTo: 'local' | 'provider', minutes: number) => {
    run(`INSERT INTO drafts (id, account_id, kind, source_message_id, state, save_to, to_json, cc_json, subject, body_text, include_quote, engine, created_by, save_queued, created_at, updated_at)
      VALUES (?, 'primary', ?, ?, 'ready', ?, ?, '[]', ?, ?, 0, 'given', ?, ?, ?, ?)`, id, kind, kind === 'reply' ? messageId : null, saveTo, JSON.stringify([to]), subject, body, createdBy, saveTo === 'provider' ? 1 : 0, at - minutes * MINUTE, at - minutes * MINUTE);
    writeAudit(db, { at: at - minutes * MINUTE, actor: createdBy, event: 'draft.created', accountId: 'primary', messageId: kind === 'reply' ? messageId : null, detail: { kind, draft: id, recipients: 1, save_to: saveTo } });
  };
  const content = (id: string, kind: 'reply' | 'new', text: string, author: 'cli' | 'mcp', messageHeader: string, copy: { sent_copy: 'append'; sent_folder: 'Sent' } | { sent_copy: 'provider'; sent_folder: null }, minutes: number) => ({
    from: 'user@example.test', text, message_id: messageHeader, date: at - minutes * MINUTE, in_reply_to: kind === 'reply' ? '<p1-original@example.test>' : null, references: kind === 'reply' ? ['<p1-original@example.test>'] : [],
    thread: null, draft_id: id, draft_revision: 1, draft_kind: kind, engine: 'given', author, ...copy,
  });
  const append = { sent_copy: 'append', sent_folder: 'Sent' } as const;
  const request = (id: string, draftId: string, author: 'cli' | 'mcp', text: string, messageHeader: string, minutes: number) => {
    const row = {
      id, account_id: 'primary', action: 'send', actor: author, target_message_id: messageId, target_key: String(source['content_key']),
      recipients_json: '[{"address":"alice@example.test","field":"to","origin":"sender"}]', subject: 'Re: phase one original',
      content_json: JSON.stringify({ ...content(draftId, 'reply', text, author, messageHeader, append, minutes), warnings: [{ code: 'reply_to_unknown', values: [] }, ...(author === 'mcp' ? [{ code: 'agent_text', values: [] }] : [])] }),
      created_at: at - minutes * MINUTE, expires_at: at - minutes * MINUTE + DAY,
    };
    const hash = payloadHash(row);
    run(`INSERT INTO approval_requests (id, account_id, action, actor, target_message_id, target_key, recipients_json, subject, content_json, created_at, expires_at, payload_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.account_id, row.action, row.actor, row.target_message_id, row.target_key, row.recipients_json, row.subject, row.content_json, row.created_at, row.expires_at, hash);
    const audited = writeAudit(db, { at: row.created_at, actor: author, event: 'approval.requested', accountId: 'primary', messageId, approvalId: id, detail: { kind: 'send', payload_sha256: hash, recipients: 1, draft: draftId } });
    return { hash, audited };
  };

  draft(PHASE3.sentDraft, 'reply', 'alice@example.test', 'Re: phase one original', 'Sent in phase three.', 'cli', 'local', 21);
  const sent = request(PHASE3.sentRequest, PHASE3.sentDraft, 'cli', 'Sent in phase three.', '<p3-sent@example.test>', 20);
  run("INSERT INTO approval_decisions (request_id, decision, payload_sha256, decided_at) VALUES (?, 'approved', ?, ?)", PHASE3.sentRequest, sent.hash, at - 19 * MINUTE);
  run(`INSERT INTO operations (account_id, kind, approval_id, message_id, state, attempts, claim, claimed_until, dispatched_at, outcome, created_at, finished_at)
    VALUES ('primary', 'send', ?, ?, 'done', 1, 'claim', ?, ?, 'done', ?, ?)`, PHASE3.sentRequest, messageId, at - 9 * MINUTE, at - 19 * MINUTE, at - 19 * MINUTE, at - 19 * MINUTE);

  draft(PHASE3.requestDraft, 'reply', 'alice@example.test', 'Re: phase one original', 'Yes, from phase three.\nSecond line: ä 😀', 'mcp', 'local', 6);
  const open = request(PHASE3.request, PHASE3.requestDraft, 'mcp', 'Yes, from phase three.\nSecond line: ä 😀', '<p3-request@example.test>', 5);
  run(`INSERT INTO notifications (dedup_key, account_id, kind, severity, channel, state, topic, topic_json, created_at) VALUES (?, 'primary', 'system', 'important', 'native', 'pending', 'approval_waiting', '{"count":1,"messages":[]}', ?)`,
    `topic:approval_waiting:primary:${open.audited}:native`, at - MINUTE);
  run("INSERT INTO notice_cursors (account_id, topic, upto, at) VALUES ('primary', 'approval_waiting', ?, ?)", open.audited, at - MINUTE);

  draft(PHASE3.savedDraft, 'new', 'bob@example.test', 'phase three saved', 'Saved by phase three.', 'cli', 'provider', 4);
  const params = { content: content(PHASE3.savedDraft, 'new', 'Saved by phase three.', 'cli', '<p3-saved@example.test>', { sent_copy: 'provider', sent_folder: null }, 4), recipients: [{ address: 'bob@example.test', field: 'to', origin: 'user' }], subject: 'phase three saved', folder: 'Drafts' };
  const save = run("INSERT INTO operations (account_id, kind, draft_id, params_json, dedup_key, state, created_at) VALUES ('primary', 'save_draft', ?, ?, ?, 'pending', ?)", PHASE3.savedDraft, JSON.stringify(params), `save:${PHASE3.savedDraft}:1`, at - 4 * MINUTE);
  writeAudit(db, { at: at - 4 * MINUTE, actor: 'cli', event: 'operation.queued', accountId: 'primary', detail: { kind: 'save_draft', operation: save, draft: PHASE3.savedDraft } });

  const rule = run(`INSERT INTO rules (position, name, enabled, match_json, action_json) VALUES (4, 'Label', 1, '{"account_id":"primary","subject_contains":"label me"}', '{"apply_label":"Later"}')`);
  run('UPDATE rules SET authorization = ? WHERE id = ?', PHASE3.ruleAuthorization, rule);
  writeAudit(db, { at: at - DAY, actor: 'cli', event: 'rulebook.changed', detail: { action: 'rule.add' } });
  db.exec('COMMIT');

  const names = db.prepare("SELECT name FROM pragma_table_list WHERE type = 'table' AND schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const tables = Object.fromEntries(names.map(({ name }) => [String(name), db.prepare(`SELECT * FROM "${String(name)}"`).all().map((row) => ({ ...row }))]));
  db.close();
  return { connect, tables };
}
