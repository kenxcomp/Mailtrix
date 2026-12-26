import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { createServices, type ServiceCheckpoint } from '../../src/app/services.ts';
import { HOME_FILES } from '../../src/domain/contracts/settings.ts';
import { deleteBackupOf } from '../../src/storage/backup.ts';
import { lastResult } from '../../src/storage/channel-store.ts';
import { openDatabase, type OpenOptions, type UpgradeCheckpoint } from '../../src/storage/database.ts';
import { tryLock } from '../../src/storage/lock.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/storage/migrations/index.ts';
import { IS_VISIBLE } from '../../src/storage/visibility.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { mail } from '../support/mail.ts';
import { createPhase1Home } from '../support/phase1-home.ts';
import { createPhase2Home } from '../support/phase2-home.ts';
import { tempDir } from '../support/system.ts';
import { VendorNet, type VendorRequest } from '../support/vendor-net.ts';

const pair = selfSignedCert();
const DAY = 24 * 60 * 60 * 1000;

async function phase1(t: test.TestContext) {
  const server = await FakeImapServer.start({ security: 'tls', ...pair });
  t.after(() => server.stop());
  const clock = new FakeClock(Date.now());
  const home = join(tempDir(t), 'home');
  const credentials = new MemoryCredentialStore();
  const old = createPhase1Home(home, server, pair.cert, clock.now(), credentials);
  const backup = join(home, HOME_FILES.upgradeBackup);
  return {
    home, clock, credentials, old, backup,
    open: (options: OpenOptions = {}, migrations = MIGRATIONS) => { const db = openDatabase(home, 'readwrite', migrations, options); t.after(() => { if (db.isOpen) db.close(); }); return db; },
    services: (checkpoint?: (name: ServiceCheckpoint) => void) => { const s = createServices({ home, clock, credentials, ...(checkpoint ? { checkpoint } : {}) }); t.after(() => s.close()); return s; },
  };
}
const version = (path: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare('PRAGMA user_version').get()!['user_version']; } finally { db.close(); } };
const foreignKeys = (db: DatabaseSync) => db.prepare('PRAGMA foreign_keys').get()!['foreign_keys'];

test('an upgrade holds both locks from before the backup until its commit', async (t) => {
  const { home, open, old, backup } = await phase1(t);
  const seen: UpgradeCheckpoint[] = [];
  const db = open({
    checkpoint(name) {
      seen.push(name);
      assert.equal(tryLock(home, HOME_FILES.daemonLock), null, name);
      assert.equal(existsSync(backup), name !== 'upgrade.locked');
      if (name === 'upgrade.committed') return;
      const writer = old.connect();
      writer.exec('PRAGMA busy_timeout=0');
      assert.throws(() => writer.exec("INSERT INTO preferences (text) VALUES ('late')"), /locked/, name);
      writer.close();
    },
  });
  assert.deepEqual(seen, ['upgrade.locked', 'upgrade.backup_written', 'upgrade.before_commit', 'upgrade.committed']);
  tryLock(home, HOME_FILES.daemonLock)!.release();
  assert.equal(foreignKeys(db), 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()!['n'], old.tables['messages']!.length);
  assert.equal(version(backup), 1);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(home).filter((name) => name.includes('backup')), [HOME_FILES.upgradeBackup]);
});

test('a crash or a failed migration rolls back, and the next attempt succeeds', async (t) => {
  const { home, open, old } = await phase1(t);
  const path = join(home, HOME_FILES.database);
  for (const step of ['upgrade.locked', 'upgrade.backup_written', 'upgrade.before_commit']) {
    assert.throws(() => open({ checkpoint: (name) => { if (name === step) throw new Error('crash'); } }), /crash/);
    assert.equal(version(path), 1, step);
  }
  const broken = [...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'CREATE TABLE sentinel (id INTEGER); BROKEN' }];
  assert.throws(() => open({}, broken), { code: 'schema_not_ready' });
  const dangling = [MIGRATIONS[0]!, { version: 2, sql: 'DELETE FROM credential_refs', rebuildsTables: true }];
  assert.throws(() => open({}, dangling), { code: 'schema_not_ready' });
  assert.equal(version(path), 1);
  const db = open();
  assert.equal(version(path), SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT count(*) AS n FROM credential_refs').get()!['n'], old.tables['credential_refs']!.length);
});

test('a held daemon lock blocks the upgrade unless the caller holds it', async (t) => {
  const { home, open, backup } = await phase1(t);
  const lock = tryLock(home, HOME_FILES.daemonLock)!;
  assert.throws(() => open({ lockWaitMs: 60 }), { code: 'daemon_running' });
  assert.equal(existsSync(backup), false);
  open({ holdsDaemonLock: true });
  open({ lockWaitMs: 0 });
  lock.release();
});

test('a read-only look at an older database adds no file', async (t) => {
  const { home } = await phase1(t);
  const before = readdirSync(home);
  assert.throws(() => openDatabase(home, 'readonly'), { code: 'schema_not_ready' });
  assert.deepEqual(readdirSync(home), before);
});

test('the backup goes before an account that is in it, and with age', async (t) => {
  const { home, open, clock, services, backup } = await phase1(t);
  await assert.rejects(services((name) => { if (name === 'account.backup_deleted') throw new Error('crash'); }).accounts.remove('revoked'), /crash/);
  assert.equal(existsSync(backup), false);
  assert.equal(services().accounts.list().length, 2);

  assert.equal(deleteBackupOf(home, 'other'), false);
  const old = await phase1(t);
  old.open({ now: () => new Date(Date.now() + 13 * DAY) });
  assert.equal(existsSync(old.backup), true);
  assert.equal(deleteBackupOf(old.home, 'other'), false);
  utimesSync(old.backup, new Date(), new Date(clock.now().getTime() - 14 * DAY));
  old.open();
  assert.equal(existsSync(old.backup), true, 'without a clock the age is not judged');
  old.open({ now: () => clock.now() });
  assert.equal(existsSync(old.backup), false);
});

test('an account removed by a Phase 1 process takes the backup with it, even when its id is used again', async (t) => {
  const { old, open, backup } = await phase1(t);
  const db = open();
  const phase1Process = old.connect();
  const audit = (id: string) => phase1Process.prepare("INSERT INTO audit_log (at, actor, event, account_id, detail_json) VALUES (0, 'cli', 'account.removed', ?, '{}')").run(id);
  audit('unknown');
  open();
  assert.equal(existsSync(backup), true);
  audit('revoked');
  assert.equal(db.prepare("SELECT count(*) AS n FROM accounts WHERE id = 'revoked'").get()!['n'], 1);
  open();
  assert.equal(existsSync(backup), false);
  phase1Process.close();
});

test('the native channel keeps the result of the notification that Phase 1 created last', async (t) => {
  const failed = { state: 'failed', reason: 'delivery_failed' };
  const sent = { state: 'sent', reason: null };
  for (const [before, expected] of [[[failed], failed], [[sent], sent], [[sent, failed], failed], [[failed, sent], sent], [[], null]] as const) {
    const { old, open } = await phase1(t);
    const phase1Process = old.connect();
    phase1Process.exec("DELETE FROM notifications WHERE state = 'sent'");
    // A reason that a sent row may still carry is not a reason for its result.
    const insert = phase1Process.prepare(`INSERT INTO notifications (dedup_key, account_id, kind, severity, channel, state, reason, created_at, sent_at)
      VALUES (?, 'primary', 'storm', 'important', 'macos', ?, 'delivery_failed', ?, ?)`);
    before.forEach(({ state }, index) => insert.run(`storm:primary:${index}`, state, index, state === 'sent' ? DAY - index : null));
    // Neither of them has a result.
    for (const state of ['pending', 'suppressed']) insert.run(`storm:primary:${state}`, state, DAY, null);
    phase1Process.close();
    const result = lastResult(open(), 'native');
    assert.deepEqual(result && { ...result }, expected, before.map(({ state }) => state).join());
  }
});

type Box = 'INBOX' | 'Work';

/** The Gmail account of a home that Phase 2 has synced up to now, with one mail in the inbox if that is synced. Its database is open until `upgrade`. */
async function phase2Gmail(t: test.TestContext, boxes: Box[]) {
  const server = await FakeImapServer.start({ security: 'tls', ...pair });
  t.after(() => server.stop());
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const gmail = await FakeGmail.start(net, oauth, clock);
  const home = join(tempDir(t), 'home');
  const credentials = new MemoryCredentialStore();
  const db = createPhase2Home({ home, server, trustedCertPem: pair.cert, now: clock.now(), credentials, gmail: { api: gmail, oauth } }).connect();
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec("UPDATE accounts SET enabled = 0 WHERE provider = 'imap'");
  const work = gmail.createLabel('Work');
  const inbox = Number(db.prepare('SELECT id FROM mailbox_epochs WHERE cursor IS NOT NULL').get()!['id']);
  const copy = (table: string, id: number, changes: Record<string, string | number | null>) => {
    const columns = Object.keys(db.prepare(`SELECT * FROM ${table}`).get()!).filter((name) => name !== 'id');
    const names = Object.keys(changes);
    return Number(db.prepare(`INSERT INTO ${table} (${columns.join()}) SELECT ${columns.map((name) => (names.includes(name) ? '?' : name)).join()} FROM ${table} WHERE id = ?`)
      .run(...columns.filter((name) => names.includes(name)).map((name) => changes[name]!), id).lastInsertRowid);
  };
  const epochs = { INBOX: inbox, Work: 0 };
  if (boxes.includes('Work')) {
    const mailbox = copy('mailboxes', Number(db.prepare('SELECT mailbox_id FROM mailbox_epochs WHERE id = ?').get(inbox)!['mailbox_id']), { path: 'Work' });
    epochs.Work = copy('mailbox_epochs', inbox, { mailbox_id: mailbox, remote_mailbox_id: work });
    db.prepare('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?').run(epochs.Work, mailbox);
  }
  if (!boxes.includes('INBOX')) db.exec("DELETE FROM messages WHERE account_id = 'gmail'; DELETE FROM mailboxes WHERE account_id = 'gmail' AND path = 'INBOX'");
  const readAt = (remoteId: string) => ({ url }: VendorRequest) => url.pathname.endsWith(`/messages/${remoteId}`);
  let services: ReturnType<typeof createServices>;
  const f = {
    db, gmail, clock, epochs, copy,
    /** One mail at Gmail, and its row in each synced mailbox that has it. It is stored, unless its state says otherwise. */
    keep: (subject: string, labels: Box[], { age = DAY, state = 'stored' }: { age?: number; state?: 'stored' | 'pending' | 'check' } = {}): string => {
      const at = clock.now().getTime() - age;
      const message = gmail.deliver(mail({ subject }), { labels: labels.map((name) => (name === 'Work' ? work : name)), receivedAt: new Date(at) });
      const id = state === 'stored' ? Number(db.prepare(`INSERT INTO messages (account_id, content_key, thread_id, subject, to_json, cc_json, received_at, size, body_text, body_main, parse_status, origin, is_bulk, security_json)
        SELECT 'gmail', ?, id, ?, '[]', '[]', ?, 1, '', '', 'ok', 'live', 0, '{"level":"none","codes":[],"verifiedAuthentication":[]}' FROM threads WHERE account_id = 'gmail'`).run(`gmail:${message.id}`, subject, at).lastInsertRowid) : null;
      if (id !== null) db.prepare("INSERT INTO triage_jobs (message_id, state, starts) VALUES (?, 'done', 1)").run(id);
      for (const box of boxes) if (labels.includes(box)) {
        const uid = Number(db.prepare('SELECT coalesce(max(uid), 0) + 1 AS uid FROM remote_items WHERE epoch_id = ?').get(epochs[box])!['uid']);
        db.prepare('INSERT INTO remote_items (epoch_id, remote_id, uid, received_at, state, round, position) VALUES (?, ?, ?, ?, ?, 1, ?)').run(epochs[box], message.id, uid, state === 'check' ? null : at, state, uid);
        if (id !== null) db.prepare('INSERT INTO message_locations (epoch_id, uid, message_id, seen, flagged) VALUES (?, ?, ?, 0, 0)').run(epochs[box], uid, id);
      }
      return message.id;
    },
    upgrade: () => {
      db.prepare("UPDATE mailbox_epochs SET cursor = json_set(cursor, '$.start', ?) WHERE cursor IS NOT NULL").run(gmail.historyId);
      db.close();
      services = createServices({ home, clock, credentials, http: net.transport });
      t.after(() => services.close());
      return services;
    },
    rows: (sql: string) => { const open = new DatabaseSync(join(home, HOME_FILES.database), { readOnly: true }); try { return open.prepare(sql).all().map((row) => Object.values(row).join(' ')); } finally { open.close(); } },
    visible: () => f.rows(`SELECT subject FROM messages m WHERE account_id = 'gmail' AND ${IS_VISIBLE} ORDER BY id`),
    items: () => f.rows(`SELECT b.path, i.remote_id, i.state, coalesce(i.in_inbox, '-') FROM remote_items i JOIN mailboxes b ON b.current_epoch_id = i.epoch_id ORDER BY b.id, i.uid`),
    states: (id: string) => gmail.host.count((request) => readAt(id)(request) && request.url.searchParams.get('format') === 'minimal'),
    loads: () => gmail.host.count(({ url }) => url.searchParams.get('format') === 'raw'),
    sync: async () => {
      const engine = await createEngine({ home, clock, credentials, notifier: new RecordingNotifier(), http: net.transport, random: () => 0.5 });
      try { return (await engine.runOnce({ force: true })).accounts.find(({ accountId }) => accountId === 'gmail')?.errorCode; } finally { await engine.stop(); }
    },
    allow: () => services.accounts.setWritePolicy('gmail', 'gated_send', {
      login: { method: 'loopback', prompt: (prompt) => { if (prompt.kind === 'url') void oauth.browse(prompt.url, { mailbox: gmail.address }); } }, confirm: async () => 'gmail',
    }),
    approve: async (id: string) => (await services.approvals.approve(id, async ({ payloadSha256 }) => payloadSha256.slice(0, 6))).outcome,
    readAt,
  };
  return f;
}

test('Gmail mail from Phase 2: the first sync reads whether it is in the inbox, if its place does not tell', async (t) => {
  for (const boxes of [['INBOX', 'Work'], ['Work']] satisfies Box[][]) await t.test(boxes.join(' and '), async (t) => {
    const f = await phase2Gmail(t, boxes);
    const archived = f.keep('archived', ['Work']);
    const both = f.keep('both', ['INBOX', 'Work']);
    f.upgrade();
    const synced = boxes.length === 2;
    const work = (items: string[]) => items.filter((item) => item.startsWith('Work'));
    assert.deepEqual(work(f.items()), [`Work ${archived} check -`, synced ? `Work ${both} stored 1` : `Work ${both} check -`]);
    const visible = f.visible();
    assert.equal(visible.length, synced ? 3 : 2);
    f.gmail.host.intercept = () => { assert.deepEqual(f.visible(), visible); return undefined; };
    assert.equal(await f.sync(), null);
    assert.deepEqual([work(f.items()), f.visible()], [[`Work ${archived} stored 0`, `Work ${both} stored 1`], visible]);
    assert.deepEqual([f.states(archived), f.states(both), f.loads()], [1, synced ? 0 : 1, 0]);
    await f.sync();
    assert.equal(f.states(archived), 1);
  });
});

test('Gmail mail from Phase 2 that goes to the inbox after a request is left alone, also before the first sync', async (t) => {
  for (const boxes of [['INBOX', 'Work'], ['Work']] satisfies Box[][]) await t.test(boxes.join(' and '), async (t) => {
    const f = await phase2Gmail(t, boxes);
    f.gmail.createLabel('Later');
    const remote = f.keep('archived', ['Work']);
    const { mail: actions, ...services } = f.upgrade();
    await f.allow();
    const [id = ''] = f.rows("SELECT id FROM messages WHERE subject = 'archived'");
    const requests = [actions.label(id, 'Later'), actions.archive(id), actions.quarantine(id), actions.delete(id)];
    f.gmail.addLabels(remote, 'INBOX');
    for (const { approvalId } of requests) assert.equal(await f.approve(approvalId), 'gone');
    assert.equal(f.gmail.host.count(({ method }) => method === 'POST'), 0);
    // It is not `gone` for ever.
    assert.equal(await f.sync(), null);
    assert.equal(await f.approve(actions.quarantine(id).approvalId), 'done');
    assert.equal(services.audit.verify().ok, true);
  });
});

test('Gmail mail from Phase 2: a first listing that was open at the upgrade is finished as usual', async (t) => {
  for (const listing of ['reading', 'choosing']) await t.test(listing, async (t) => {
    const f = await phase2Gmail(t, ['Work']);
    const since = Math.floor((f.clock.now().getTime() - 14 * DAY) / 1000);
    f.db.prepare("UPDATE mailbox_epochs SET is_first = 1, listing = ?, cursor = CASE ? WHEN 'reading' THEN json_set(cursor, '$.after', ?) ELSE cursor END WHERE cursor IS NOT NULL").run(listing, listing, since);
    const ids = [f.keep('live', ['Work']), f.keep('accepted', ['Work'], { age: 3 * DAY, state: 'pending' }), f.keep('named', ['Work'], { age: 4 * DAY, state: 'check' })];
    f.upgrade();
    assert.equal(await f.sync(), null);
    assert.deepEqual([f.visible(), f.items()], [['live', 'named', 'accepted'], ids.map((id) => `Work ${id} stored 0`)]);
    assert.deepEqual([f.loads(), f.rows("SELECT listing, is_first FROM mailbox_epochs WHERE cursor IS NOT NULL")], [2, ['done 0']]);
  });
});

test('Gmail mail from Phase 2 whose state cannot be read stays visible and counts as outside the inbox', async (t) => {
  const f = await phase2Gmail(t, ['Work']);
  const [bad, good] = [f.keep('bad', ['Work']), f.keep('good', ['Work'])];
  f.upgrade();
  f.gmail.host.intercept = (request) => (f.readAt(bad)(request) ? 'drop' : undefined);
  for (let i = 0; i < 4; i += 1) {
    await f.sync();
    assert.deepEqual([f.visible(), f.items()], [['bad', 'good'], [`Work ${bad} ${i < 2 ? 'check' : 'stored'} -`, `Work ${good} stored 0`]]);
  }
  assert.deepEqual([f.states(bad), f.loads()], [3, 0]);
});

test('only rows of Gmail mail whose place does not tell about the inbox are marked at the upgrade', async (t) => {
  const f = await phase2Gmail(t, ['INBOX', 'Work']);
  const [archived, both] = [f.keep('archived', ['Work']), f.keep('both', ['INBOX', 'Work'])];
  const item = f.db.prepare("INSERT INTO remote_items (epoch_id, remote_id, uid, received_at, state) VALUES (?, ?, ?, 1, ?)");
  item.run(f.epochs.Work, 'left', 11, 'absent');
  item.run(f.epochs.Work, 'old', 12, 'skipped');
  item.run(f.epochs.Work, 'coming', 13, 'pending');
  item.run(f.epochs.INBOX, 'coming', 13, 'pending');
  // Archived since, but nobody has looked yet.
  item.run(f.epochs.Work, 'leaving', 14, 'stored');
  item.run(f.epochs.INBOX, 'leaving', 14, 'check');
  /** Another account with an inbox that has mail of the same id. */
  const other = (id: string, provider: string, tenant: string | null) => {
    f.db.prepare(`INSERT INTO accounts (id, generation, credential_ref, label, provider, address, poll_seconds, created_at, oauth_client_id, oauth_tenant)
      SELECT ?, generation, credential_ref, label, ?, address, poll_seconds, created_at, oauth_client_id, ? FROM accounts WHERE id = 'gmail'`).run(id, provider, tenant);
    const box = Number(f.db.prepare("INSERT INTO mailboxes (account_id, path) VALUES (?, ?)").run(id, provider === 'gmail' ? 'INBOX' : 'Archive').lastInsertRowid);
    const epoch = f.copy('mailbox_epochs', f.epochs.INBOX, { mailbox_id: box });
    f.db.prepare('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?').run(epoch, box);
    item.run(epoch, archived, 1, 'stored');
  };
  other('second', 'gmail', null);
  other('graph', 'outlook', 'common');
  f.upgrade();
  const [first, ...items] = f.items();
  assert.match(first!, /^INBOX \w+ stored 1$/);
  assert.deepEqual(items, [
    `INBOX ${both} stored 1`, 'INBOX coming pending 1', 'INBOX leaving check -',
    `Work ${archived} check -`, `Work ${both} stored 1`, 'Work left absent -', 'Work old skipped -', 'Work coming pending 1', 'Work leaving check -',
    `INBOX ${archived} stored 1`, `Archive ${archived} stored -`,
  ]);
});
