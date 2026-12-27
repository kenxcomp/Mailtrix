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
  const open = (migrations: readonly Migration[] = MIGRATIONS, options: OpenOptions = {}) => { const db = openDatabase(home, 'readwrite', migrations, options); t.after(() => { if (db.isOpen) db.close(); }); return db; };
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

test('an older draft that a model wrote from notes about a mail is marked, and no other', async (t) => {
  const { open } = await phase4(t);
  const old = open(MIGRATIONS.slice(0, 4));
  const source = old.prepare("SELECT min(id) AS id FROM messages WHERE account_id = 'primary'").get()!['id']!;
  const cases = [[source, 'notes', 'llm', 1], [source, 'notes', 'given', 1], [source, 'notes', 'template', 0], [source, 'notes', null, 0], [source, null, 'given', 0], [null, 'notes', 'llm', 0]] as const;
  const id = (i: number) => `00000000-0000-4000-8000-0000000000a${i}`;
  for (const [i, [message, intent, engine]] of cases.entries()) {
    old.prepare(`INSERT INTO drafts (id, account_id, kind, source_message_id, state, save_to, to_json, cc_json, subject, body_text, include_quote, intent, engine, created_by, created_at, updated_at)
      VALUES (?, 'primary', ?, ?, ?, 'local', '["a@x.test"]', '[]', 's', 't', 0, ?, ?, 'cli', 1, 1)`).run(id(i), message === null ? 'new' : 'reply', message, engine === null ? 'generating' : 'ready', intent, engine);
  }
  old.close();
  const db = open();
  assert.deepEqual(cases.map((_, i) => db.prepare('SELECT has_mail FROM drafts WHERE id = ?').get(id(i))!['has_mail']), cases.map(([, , , marked]) => marked));
});

test('the backup of version 4 goes when it is too old', async (t) => {
  const { open, backup } = await phase4(t);
  open();
  open(MIGRATIONS, { now: () => new Date(statSync(backup).mtime.getTime() + LIMITS.backupKeepMs) });
  assert.equal(existsSync(backup), false);
});
