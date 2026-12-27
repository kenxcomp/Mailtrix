import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { HOME_FILES } from '../../src/domain/contracts/settings.ts';
import { listBackups } from '../../src/storage/backup.ts';
import { openDatabase, type OpenOptions } from '../../src/storage/database.ts';
import { MIGRATIONS, type Migration } from '../../src/storage/migrations/index.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { FakeClock, FakeZone, MemoryCredentialStore } from '../support/fakes.ts';
import { createPhase4Home } from '../support/phase4-home.ts';
import { tempDir } from '../support/system.ts';

const cert = selfSignedCert();

async function phase4(t: TestContext) {
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const home = join(tempDir(t), 'home');
  const { tables } = createPhase4Home({ home, server, trustedCertPem: cert.cert, now: clock.now(), credentials });
  const open = (migrations: readonly Migration[] = MIGRATIONS, options: OpenOptions = {}) => { const db = openDatabase(home, 'readwrite', migrations, options); t.after(() => db.close()); return db; };
  const version = () => { const db = new DatabaseSync(join(home, HOME_FILES.database), { readOnly: true }); try { return db.prepare('PRAGMA user_version').get()!['user_version']; } finally { db.close(); } };
  return { home, clock, credentials, tables, open, version, backup: join(home, HOME_FILES.upgradeBackupV4) };
}
const withCheck = (check: Migration['check']): Migration[] => [...MIGRATIONS.slice(0, 4), { ...MIGRATIONS[4]!, check: check! }];

test('the check of a migration runs directly before it and after the last one, inside the transaction', async (t) => {
  const { open } = await phase4(t);
  const seen: string[] = [];
  const db = open([...withCheck((at) => {
    seen.push(`${at.isTransaction} ${String(at.prepare('PRAGMA user_version').get()!['user_version'])}`);
    return 'same';
  }), { version: 6, sql: 'CREATE TABLE later (id INTEGER PRIMARY KEY) STRICT' }]);
  assert.deepEqual(seen, ['true 4', 'true 6']);
  db.exec('DROP TABLE later; PRAGMA user_version=5');
});

test('an upgrade whose check throws or says something else is rolled back, and works later', async (t) => {
  const { open, version, home } = await phase4(t);
  let calls = 0;
  for (const check of [() => { throw new Error('damaged at /private/path'); }, () => String(calls += 1)]) {
    assert.throws(() => open(withCheck(check)), (error: Error & { code: string }) => error.code === 'schema_not_ready' && !error.message.includes('path'));
    assert.equal(version(), 4);
  }
  assert.deepEqual(listBackups(home).map((backup) => backup.version), [4]);
  open();
  assert.equal(version(), 5);
});

test('a home of Phase 4A keeps every row, and its backup goes after its time or with an account', async (t) => {
  const { home, clock, credentials, tables, open, backup } = await phase4(t);
  const db = open();
  for (const [name, before] of Object.entries(tables)) {
    const after = db.prepare(`SELECT * FROM "${name}"`).all();
    assert.equal(after.length, before.length, name);
    for (const [i, row] of before.entries()) assert.deepEqual({ ...after[i], ...row }, { ...after[i] }, name);
  }
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  open(MIGRATIONS, { now: () => new Date(statSync(backup).mtimeMs + LIMITS.backupKeepMs - 1000) });
  assert.equal(existsSync(backup), true);
  const services = createServices({ home, clock, credentials, zone: new FakeZone().read });
  t.after(() => services.close());
  await services.accounts.remove('primary');
  assert.equal(existsSync(backup), false);
});

test('the backup of version 4 goes when it is too old', async (t) => {
  const { open, backup } = await phase4(t);
  open();
  open(MIGRATIONS, { now: () => new Date(statSync(backup).mtime.getTime() + LIMITS.backupKeepMs) });
  assert.equal(existsSync(backup), false);
});
