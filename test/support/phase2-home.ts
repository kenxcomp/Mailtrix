import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encodeBundle } from '../../src/credentials/bundle.ts';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import { WEBHOOK_URL } from './fake-channels.ts';
import type { FakeGmail } from './fake-gmail.ts';
import type { FakeImapServer } from './fake-imap.ts';
import type { FakeOAuth } from './fake-oauth.ts';
import type { MemoryCredentialStore } from './fakes.ts';
import { mail } from './mail.ts';
import { createPhase1Home, type Phase1Home } from './phase1-home.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface Phase2Options {
  home: string; server: FakeImapServer; trustedCertPem: string; now: Date; credentials: MemoryCredentialStore;
  /** Adds the account `gmail`, synced up to the newest change of this mailbox, with one stored message and a valid login. */
  gmail?: { api: FakeGmail; oauth: FakeOAuth };
}

/**
 * A home as a used Phase 2 leaves it, made with the migrations of Phases 1 and 2 alone: the one of `createPhase1Home`
 * after the upgrade, with a webhook channel, a delivered notice on it, a digest section and a rule of its own.
 */
export function createPhase2Home({ home, server, trustedCertPem, now, credentials, gmail }: Phase2Options): Phase1Home {
  createPhase1Home(home, server, trustedCertPem, now, credentials);
  const connect = () => {
    const db = new DatabaseSync(join(home, 'mailtrix.db'), { timeout: 2000 });
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    return db;
  };
  const db = connect();
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  db.exec(MIGRATIONS[1]!.sql);
  db.exec('PRAGMA user_version=2; COMMIT; PRAGMA foreign_keys=ON');
  const at = now.getTime();
  const run = (sql: string, ...values: (string | number | null)[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);
  const storeBundle = (ref: string, kind: 'oauth' | 'channel', value: object) => {
    const parts = encodeBundle(ref, value);
    for (const part of parts) credentials.items.set(part.ref, part.secret.reveal());
    run("INSERT INTO credential_refs (ref, kind, state, updated_at, parts) VALUES (?, ?, 'active', ?, ?)", ref, kind, at - 2 * DAY, parts.length);
  };

  const channelRef = '00000000-0000-4000-8000-000000000004';
  storeBundle(channelRef, 'channel', { url: WEBHOOK_URL });
  run(`INSERT INTO notifier_channels (id, kind, credential_ref, min_severity, content, account_ids, created_at, last_result)
    VALUES ('hook', 'webhook', ?, 'urgent', 'metadata', '["primary"]', ?, 'sent')`, channelRef, at - 2 * DAY);
  run(`INSERT INTO notifications (dedup_key, account_id, message_id, thread_id, kind, severity, channel, state, attempts, suppressed_count, created_at, sent_at)
    SELECT 'message:' || id || ':hook', account_id, id, thread_id, 'message', 'urgent', 'hook', 'sent', 1, 0, ?1, ?1 FROM messages WHERE subject = 'phase one delivered'`, at - 10 * MINUTE);
  run("INSERT INTO digest_sections (id, title, position) VALUES ('news', 'News', 1)");
  run("UPDATE subscriptions SET section_id = 'news'");
  run("INSERT INTO rules (position, name, enabled, match_json, action_json) VALUES (3, 'Subjects', 1, '{\"subject_contains\":\"invoice\"}', '{\"severity\":\"important\"}')");
  run("INSERT INTO audit_log (at, actor, event, account_id, detail_json) VALUES (?, 'cli', 'channel.added', NULL, '{\"channel\":\"hook\",\"kind\":\"webhook\",\"min_severity\":\"urgent\",\"content\":\"metadata\"}')", at - 2 * DAY);

  if (gmail) {
    const { api, oauth } = gmail;
    const received = at - 90 * MINUTE;
    const remote = api.deliver(mail({ subject: 'phase two gmail', to: api.address, messageId: '<p2-gmail@example.test>' }), { receivedAt: new Date(received) });
    const tokens = oauth.issue(api.address);
    const ref = '00000000-0000-4000-8000-000000000005';
    storeBundle(ref, 'oauth', { access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_at: tokens.expires_at, scopes: tokens.scope.split(' '), client_secret: oauth.clientSecret });
    run(`INSERT INTO accounts (id, generation, credential_ref, label, provider, address, poll_seconds, created_at, oauth_client_id, remote_identity)
      VALUES ('gmail', 'gen-gmail', ?, 'Gmail', 'gmail', ?, 60, ?, 'client-fixture', ?)`, ref, api.address, at - 2 * DAY, api.address);
    run("INSERT INTO account_status (account_id, state, failures, last_success_at) VALUES ('gmail', 'ok', 0, ?)", at - MINUTE);
    const mailbox = run("INSERT INTO mailboxes (account_id, path, last_success_at) VALUES ('gmail', 'INBOX', ?)", at - MINUTE);
    const epoch = run(`INSERT INTO mailbox_epochs (mailbox_id, uid_validity, last_uid, backfill_through, since, live_after, is_first, state, created_at, cursor, remote_mailbox_id, round, listing)
      VALUES (?, '00000000-0000-4000-8000-000000000006', 0, 0, ?, ?, 0, 'active', ?, ?, 'INBOX', 1, 'done')`, mailbox, at - 16 * DAY, at - 2 * DAY, at - 2 * DAY, JSON.stringify({ start: api.historyId }));
    run('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?', epoch, mailbox);
    const thread = run("INSERT INTO threads (account_id, last_message_at) VALUES ('gmail', ?)", received);
    const id = run(`INSERT INTO messages (account_id, content_key, thread_id, message_id_header, subject, from_name, from_address, to_json, cc_json, sent_at, received_at, size,
        body_text, body_main, parse_status, origin, is_bulk, security_json, provider_thread_id, priority)
      VALUES ('gmail', ?, ?, '<p2-gmail@example.test>', 'phase two gmail', 'Alice Example', 'alice@example.test', ?, '[]', ?, ?, ?, 'body of phase two gmail', 'body of phase two gmail',
        'ok', 'live', 0, '{"level":"none","codes":[],"verifiedAuthentication":[]}', ?, 'normal')`,
    `gmail:${remote.id}`, thread, JSON.stringify([api.address]), received, received, remote.raw.length, remote.threadId);
    run("INSERT INTO message_refs (account_id, ref, message_id) VALUES ('gmail', '<p2-gmail@example.test>', ?)", id);
    run(`INSERT INTO remote_items (epoch_id, remote_id, uid, received_at, size, thread_key, seen, flagged, state, round, position) VALUES (?, ?, 1, ?, ?, ?, 0, 0, 'stored', 1, 1)`,
      epoch, remote.id, received, remote.raw.length, remote.threadId);
    run('INSERT INTO message_locations (epoch_id, uid, message_id, seen, flagged) VALUES (?, 1, ?, 0, 0)', epoch, id);
    run("INSERT INTO triage_jobs (message_id, state, starts) VALUES (?, 'done', 1)", id);
    run(`INSERT INTO triage_results (message_id, engine, category, severity, summary, reason, rulebook_version, created_at) VALUES (?, 'rules', 'work', 'normal', 'summary', 'fixture', 1, ?)`, id, received);
    run("INSERT INTO audit_log (at, actor, event, account_id, detail_json) VALUES (?, 'cli', 'account.added', 'gmail', '{\"egress_policy\":\"local_only\",\"mailboxes\":1}')", at - 2 * DAY);
  }

  const names = db.prepare("SELECT name FROM pragma_table_list WHERE type = 'table' AND schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const tables = Object.fromEntries(names.map(({ name }) => [String(name), db.prepare(`SELECT * FROM "${String(name)}"`).all().map((row) => ({ ...row }))]));
  db.close();
  return { connect, tables };
}
