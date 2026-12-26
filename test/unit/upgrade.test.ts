import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createServices, type ServiceCheckpoint } from '../../src/app/services.ts';
import { HOME_FILES } from '../../src/domain/contracts/settings.ts';
import { deleteBackupOf } from '../../src/storage/backup.ts';
import { lastResult } from '../../src/storage/channel-store.ts';
import { openDatabase, type OpenOptions, type UpgradeCheckpoint } from '../../src/storage/database.ts';
import { tryLock } from '../../src/storage/lock.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/storage/migrations/index.ts';
import { FakeClock, MemoryCredentialStore } from '../support/fakes.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { createPhase1Home } from '../support/phase1-home.ts';
import { tempDir } from '../support/system.ts';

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
