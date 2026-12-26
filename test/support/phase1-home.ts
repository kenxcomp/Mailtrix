import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import type { FakeImapServer } from './fake-imap.ts';
import { mail } from './mail.ts';
import type { MemoryCredentialStore } from './fakes.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface Phase1Home {
  /** Opens the database like a Phase 1 process: read and write, no knowledge of the new locks or tables. */
  connect: () => DatabaseSync;
  /** All rows of all tables, taken before the upgrade. FTS shadow tables are left out. */
  tables: Record<string, Record<string, SQLOutputValue>[]>;
}

/**
 * A home as a used Phase 1 leaves it, made with the Phase 1 migration alone. All servers are given as they were synced.
 *
 * - `primary` on `server`: synced up to its last UID, with a thread, a read, a flagged and a removed message, list mail,
 *   an attachment, a triage result each, one delivered message notice (10 minutes ago), one waiting and one doubled by
 *   a change of `MAILTRIX_NOTIFIER`, and a waiting storm summary that is due in an hour.
 * - `revoked`: `auth_failed` with a waiting account notice. Its server does not exist.
 * - a model profile, two rules, a preference and audit rows.
 */
export function createPhase1Home(home: string, server: FakeImapServer, trustedCertPem: string, now: Date, credentials: MemoryCredentialStore): Phase1Home {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const connect = () => {
    const db = new DatabaseSync(join(home, 'mailtrix.db'), { timeout: 2000 });
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    return db;
  };
  const db = connect();
  const at = now.getTime();
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(MIGRATIONS[0]!.sql);
  db.exec('PRAGMA user_version=1');
  const run = (sql: string, ...values: (string | number | null)[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);

  const refs = { primary: '00000000-0000-4000-8000-000000000001', revoked: '00000000-0000-4000-8000-000000000002', model: '00000000-0000-4000-8000-000000000003' };
  credentials.items.set(refs.primary, server.password);
  credentials.items.set(refs.revoked, 'phase1-revoked-password');
  credentials.items.set(refs.model, 'phase1-model-key');
  for (const [name, ref] of Object.entries(refs)) run("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES (?, ?, 'active', ?)", ref, name === 'model' ? 'llm' : 'imap', at - 9 * DAY);
  run("INSERT INTO llm_profiles (id, generation, credential_ref, provider, base_url, model, runs_locally, daily_limit) VALUES ('model', 'gen-model', ?, 'openai-compatible', 'https://models.example.test/v1', 'fixture', 0, 100)", refs.model);
  const account = `INSERT INTO accounts (id, generation, credential_ref, label, provider, address, host, port, tls_mode, trusted_cert_pem, username, poll_seconds,
    trusted_authserv_ids, egress_policy, llm_profile_id, enabled, created_at) VALUES (?, ?, ?, ?, 'imap', ?, ?, ?, 'tls', ?, ?, ?, ?, ?, ?, 1, ?)`;
  run(account, 'primary', 'gen-primary', refs.primary, 'Work', 'user@example.test', server.host, server.port, trustedCertPem, server.user, 60, '["mx.example.test"]', 'local_only', null, at - 9 * DAY);
  run(account, 'revoked', 'gen-revoked', refs.revoked, 'Old', 'old@example.test', '127.0.0.1', 9, null, 'old', 120, '[]', 'cloud_metadata', 'model', at - 8 * DAY);
  run("INSERT INTO account_status (account_id, state, failures, last_success_at) VALUES ('primary', 'ok', 0, ?)", at - 2 * MINUTE);
  run("INSERT INTO account_status (account_id, state, error_code, failures, last_success_at) VALUES ('revoked', 'auth_failed', 'auth_failed', 1, ?)", at - DAY);
  run("INSERT INTO mailboxes (account_id, path) VALUES ('revoked', 'INBOX')");
  const mailbox = run("INSERT INTO mailboxes (account_id, path, last_success_at) VALUES ('primary', 'INBOX', ?)", at - 2 * MINUTE);

  const list = 'List-Id: Fixture news <news.example.test>';
  const messages = [
    { subject: 'phase one original', minutes: 600, seen: true, options: { messageId: '<p1-original@example.test>' } },
    { subject: 'phase one flagged', minutes: 500, flagged: true, options: {} },
    { subject: 'phase one newsletter', minutes: 400, options: { headers: [list] } },
    { subject: 'phase one delivered', minutes: 12, options: { messageId: '<p1-delivered@example.test>' } },
    { subject: 'phase one doubled', minutes: 11, options: {} },
    { subject: 'phase one waiting', minutes: 3, options: { attachments: [{ name: 'report.pdf' }] } },
  ];
  const removedUid = server.inbox.append(mail({ subject: 'phase one removed' })).uid;
  server.inbox.remove(removedUid);
  for (const { subject, minutes, seen, flagged, options } of messages) {
    const message = server.inbox.append(mail({ subject, ...options }), { internalDate: new Date(at - minutes * MINUTE), seen: seen ?? false });
    if (flagged) message.flags.add('\\Flagged');
  }
  const lastUid = server.inbox.messages.at(-1)!.uid;
  const epoch = run(`INSERT INTO mailbox_epochs (mailbox_id, uid_validity, last_uid, backfill_through, since, live_after, is_first, state, created_at)
    VALUES (?, ?, ?, 0, ?, ?, 1, 'active', ?)`, mailbox, String(server.inbox.uidValidity), lastUid, at - 14 * DAY, at - DAY, at - 9 * DAY);
  db.prepare('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?').run(epoch, mailbox);

  const store = (subject: string, minutes: number, uid: number, extra: { seen?: boolean; flagged?: boolean; removed?: boolean; bulk?: boolean; header?: string }) => {
    const received = at - minutes * MINUTE;
    const thread = run("INSERT INTO threads (account_id, last_message_at) VALUES ('primary', ?)", received);
    const id = run(`INSERT INTO messages (account_id, content_key, thread_id, message_id_header, subject, from_name, from_address, to_json, cc_json, sent_at, received_at, size,
        body_text, body_main, parse_status, origin, is_bulk, security_json)
      VALUES ('primary', ?, ?, ?, ?, 'Alice Example', 'alice@example.test', '["user@example.test"]', '[]', ?, ?, 900, ?, ?, 'ok', 'live', ?, '{"level":"none","codes":[],"verifiedAuthentication":[]}')`,
    `phase1:${uid}`, thread, extra.header ?? null, subject, received, received, `body of ${subject}`, `body of ${subject}`, extra.bulk ? 1 : 0);
    run('INSERT INTO message_locations (epoch_id, uid, message_id, seen, flagged, removed_at) VALUES (?, ?, ?, ?, ?, ?)', epoch, uid, id, extra.seen ? 1 : 0, extra.flagged ? 1 : 0, extra.removed ? at - MINUTE : null);
    run("INSERT INTO triage_jobs (message_id, state, starts) VALUES (?, 'done', 1)", id);
    run(`INSERT INTO triage_results (message_id, engine, category, severity, summary, reason, rulebook_version, created_at) VALUES (?, 'rules', ?, ?, ?, 'fixture', 1, ?)`,
      id, extra.bulk ? 'newsletter' : 'work', extra.bulk ? 'low' : 'important', `summary of ${subject}`, received);
    if (extra.header) run("INSERT INTO message_refs (account_id, ref, message_id) VALUES ('primary', ?, ?)", extra.header, id);
    return { id, thread };
  };
  const stored = messages.map(({ subject, minutes, seen, flagged, options }, index) => store(subject, minutes, lastUid - messages.length + 1 + index, {
    seen: seen ?? false, flagged: flagged ?? false, bulk: 'headers' in options, ...('messageId' in options && options.messageId ? { header: options.messageId } : {}),
  }));
  store('phase one removed', 700, removedUid, { removed: true });
  const subscription = run("INSERT INTO subscriptions (account_id, list_key, display_name, sender_address, has_unsubscribe) VALUES ('primary', 'news.example.test', 'Fixture news', 'alice@example.test', 0)");
  run('INSERT INTO digest_entries (message_id, subscription_id, received_at) VALUES (?, ?, ?)', stored[2]!.id, subscription, at - 400 * MINUTE);
  run("INSERT INTO attachments (message_id, position, filename, mime_type, size) VALUES (?, 0, 'report.pdf', 'application/octet-stream', 4)", stored[5]!.id);

  const notice = `INSERT INTO notifications (dedup_key, account_id, message_id, thread_id, kind, severity, channel, state, reason, attempts, suppressed_count, not_before, created_at, sent_at)
    VALUES (?, ?, ?, ?, ?, 'important', ?, ?, ?, ?, ?, ?, ?, ?)`;
  const [delivered, doubled, waiting] = [stored[3]!, stored[4]!, stored[5]!];
  run(notice, `message:${delivered.id}:macos`, 'primary', delivered.id, delivered.thread, 'message', 'macos', 'sent', null, 1, 0, null, at - 10 * MINUTE, at - 10 * MINUTE);
  run(notice, `message:${doubled.id}:none`, 'primary', doubled.id, doubled.thread, 'message', 'none', 'suppressed', 'already_read', 0, 0, null, at - 10 * MINUTE, null);
  run(notice, `message:${doubled.id}:macos`, 'primary', doubled.id, doubled.thread, 'message', 'macos', 'sent', null, 1, 0, null, at - 9 * MINUTE, at - 9 * MINUTE);
  run(notice, `message:${waiting.id}:macos`, 'primary', waiting.id, waiting.thread, 'message', 'macos', 'pending', null, 0, 0, null, at - 3 * MINUTE, null);
  run(notice, `storm:primary:${at}`, 'primary', null, null, 'storm', 'macos', 'pending', null, 0, 4, at + 60 * MINUTE, at - MINUTE, null);
  run(notice, 'auth:revoked:gen-revoked', 'revoked', null, null, 'system', 'macos', 'pending', null, 0, 0, null, at - DAY, null);

  run("INSERT INTO rules (position, name, enabled, match_json, action_json) VALUES (1, 'Alice', 1, '{\"from_address\":\"alice@example.test\"}', '{\"category\":\"work\"}')");
  run("INSERT INTO rules (position, name, enabled, match_json, action_json) VALUES (2, 'Off', 0, '{\"is_bulk\":true}', '{\"mute\":true}')");
  run("INSERT INTO preferences (text) VALUES ('Phase one preference')");
  run("INSERT INTO llm_usage (day, account_id, profile_id, calls) VALUES ('2026-06-14', 'revoked', 'model', 3)");
  const audit = (event: string, accountId: string | null, detail: object, days: number) => run("INSERT INTO audit_log (at, actor, event, account_id, detail_json) VALUES (?, 'cli', ?, ?, ?)", at - days * DAY, event, accountId, JSON.stringify(detail));
  audit('account.added', 'primary', { egress_policy: 'local_only', mailboxes: 1 }, 9);
  audit('credential.stored', 'primary', { ref: refs.primary, kind: 'imap' }, 9);
  audit('account.added', 'revoked', { egress_policy: 'local_only', mailboxes: 1 }, 8);
  audit('credential.stored', 'revoked', { ref: refs.revoked, kind: 'imap' }, 8);
  audit('credential.stored', null, { ref: refs.model, kind: 'llm' }, 7);

  const names = db.prepare("SELECT name FROM pragma_table_list WHERE type = 'table' AND schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const tables = Object.fromEntries(names.map(({ name }) => [String(name), db.prepare(`SELECT * FROM "${String(name)}"`).all().map((row) => ({ ...row }))]));
  db.close();
  return { connect, tables };
}
