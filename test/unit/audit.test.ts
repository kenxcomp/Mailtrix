import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { unreadableMessage } from '../../src/content/message.ts';
import { HOME_FILES } from '../../src/domain/contracts/settings.ts';
import { untrustedText } from '../../src/domain/text.ts';
import { verifyChain, writeAudit } from '../../src/storage/audit.ts';
import { deleteBackupOf, listBackups } from '../../src/storage/backup.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { insertMessage } from '../../src/storage/messages.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { FakeClock, MemoryCredentialStore } from '../support/fakes.ts';
import { createPhase2Home } from '../support/phase2-home.ts';
import { tempDir } from '../support/system.ts';
import { testHome } from './support.ts';

const pair = selfSignedCert();

async function phase2(t: TestContext) {
  const server = await FakeImapServer.start({ security: 'tls', ...pair });
  t.after(() => server.stop());
  const home = join(tempDir(t), 'home');
  const now = new Date();
  const old = createPhase2Home({ home, server, trustedCertPem: pair.cert, now, credentials: new MemoryCredentialStore() });
  return { home, old, now, backup: join(home, HOME_FILES.upgradeBackupV2) };
}

test('the first new row covers the log of the earlier versions, and later ones what an old process writes', async (t) => {
  const { home, old } = await phase2(t);
  const db = openDatabase(home, 'readwrite');
  t.after(() => db.close());
  const before = old.tables['audit_log']!.length;
  assert.deepEqual(verifyChain(db), { coveredThrough: null, uncovered: before, brokenAt: null });
  const add = (event: 'account.resumed' | 'draft.created' = 'account.resumed') => immediate(db, () => writeAudit(db, { at: 5, actor: 'cli', event, accountId: 'primary', messageId: 1, outcome: 'done', detail: { n: 1 } }));
  const first = add();
  assert.deepEqual(verifyChain(db), { coveredThrough: first, uncovered: 0, brokenAt: null });

  const process2 = old.connect();
  const oldRow = () => process2.prepare("INSERT INTO audit_log (at, actor, event, account_id, detail_json) VALUES (0, 'cli', 'account.resumed', NULL, '{}')").run();
  oldRow(); oldRow();
  assert.deepEqual(verifyChain(db), { coveredThrough: first, uncovered: 2, brokenAt: null });
  const second = add('draft.created');
  oldRow();
  process2.close();
  assert.equal(second, first + 3);
  assert.deepEqual(verifyChain(db), { coveredThrough: second, uncovered: 1, brokenAt: null });
});

test('the hash of a row is that of the documented text', (t) => {
  const { db } = testHome(t);
  db.exec('BEGIN IMMEDIATE');
  writeAudit(db, { at: 1, actor: 'mcp', event: 'request.refused', approvalId: 'x', outcome: 'failed:conflict', detail: { kind: 'send' } });
  writeAudit(db, { at: 2, actor: 'daemon', event: 'operation.finished', accountId: 'a', messageId: 7 });
  db.exec('COMMIT');
  const one = '["mailtrix-audit-v1",1,1,"mcp","request.refused",null,null,"x","failed:conflict","{\\"kind\\":\\"send\\"}"]';
  const two = '["mailtrix-audit-v1",2,2,"daemon","operation.finished","a",7,null,null,"{}"]';
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(db.prepare('SELECT hash FROM audit_log ORDER BY id').all().map((r) => r['hash']), [sha(`\n${one}`), sha(`${sha(`\n${one}`)}\n${two}`)]);
});

test('a changed, removed, inserted or swapped row is named by the first hash that does not fit', (t) => {
  const { services, db } = testHome(t);
  const seed = () => {
    db.exec('DROP TRIGGER IF EXISTS audit_log_no_update; DROP TRIGGER IF EXISTS audit_log_no_delete; DROP TRIGGER IF EXISTS audit_log_order; DROP TRIGGER IF EXISTS audit_log_last; DELETE FROM audit_log');
    for (let at = 1; at <= 5; at += 1) immediate(db, () => writeAudit(db, { at, actor: 'cli', event: 'account.resumed', detail: { at } }));
  };
  const manipulations: [string, string][] = [
    ["UPDATE audit_log SET at = 9 WHERE id = 3", '3'],
    ['DELETE FROM audit_log WHERE id = 2', '3'],
    ["DELETE FROM audit_log WHERE id = 2; INSERT INTO audit_log (id, at, actor, event, detail_json) VALUES (2, 2, 'cli', 'account.resumed', '{\"at\":2}')", '3'],
    ['UPDATE audit_log SET id = 99 WHERE id = 2; UPDATE audit_log SET id = 2 WHERE id = 3; UPDATE audit_log SET id = 3 WHERE id = 99', '2'],
    ["UPDATE audit_log SET outcome = 'done' WHERE id = 1", '1'],
  ];
  for (const [sql, brokenAt] of manipulations) {
    seed();
    assert.deepEqual(services.audit.verify(), { ok: true, covered_through: '5', uncovered: 0, broken_at: null });
    db.exec(sql);
    const result = services.audit.verify();
    // A row that lost its hash and is covered again by the next one still differs from what that hash covers.
    assert.deepEqual([result.ok, result.broken_at], [false, brokenAt], sql);
  }
});

test('the audit list has pages, newest first, and keeps the rows of a removed account', (t) => {
  const { services, db } = testHome(t);
  for (let at = 1; at <= 5; at += 1) immediate(db, () => writeAudit(db, { at, actor: 'cli', event: 'account.resumed', accountId: at % 2 ? 'gone' : 'b' }));
  const first = services.audit.list({ limit: 2 });
  assert.deepEqual(first.entries.map((e) => e.id), ['5', '4']);
  assert.deepEqual(services.audit.list({ limit: 3, cursor: first.next_cursor! }).entries.map((e) => e.id), ['3', '2', '1']);
  assert.deepEqual(services.audit.list({ accountId: 'gone' }).entries.map((e) => e.id), ['5', '3', '1']);
  for (const limit of [0, 101, 1.5]) assert.throws(() => services.audit.list({ limit }), { code: 'invalid_input' });
  assert.throws(() => services.audit.list({ cursor: 'x' }), { code: 'invalid_input' });
});

test('a version 2 database is backed up under its own name, and both backups follow the same rules', async (t) => {
  const { home, backup } = await phase2(t);
  openDatabase(home, 'readwrite').close();
  assert.deepEqual(listBackups(home).map((b) => b.version), [2]);
  const db = new DatabaseSync(backup, { readOnly: true });
  assert.equal(db.prepare('PRAGMA user_version').get()!['user_version'], 2);
  db.close();

  assert.equal(deleteBackupOf(home, 'other'), false);
  const older = join(home, HOME_FILES.upgradeBackup);
  new DatabaseSync(older).close();
  assert.equal(existsSync(older), true);
  const clock = new FakeClock(Date.now());
  utimesSync(backup, new Date(), new Date(Date.now() - 15 * 24 * 60 * 60 * 1000));
  openDatabase(home, 'readwrite', undefined, { now: () => clock.now() }).close();
  assert.deepEqual(listBackups(home).map((b) => b.version), [1], 'only the old one goes');
  // It cannot be read, so it counts as holding every account.
  const services = createServices({ home, clock, credentials: new MemoryCredentialStore() });
  t.after(() => services.close());
  await services.accounts.remove('primary');
  assert.deepEqual(listBackups(home), []);
});

test('new mail keeps its Reply-To and its references in their order; for older mail both are unknown', async (t) => {
  const { home } = await phase2(t);
  const db = openDatabase(home, 'readwrite');
  t.after(() => db.close());
  const parsed = { ...unreadableMessage(), replyToAddress: untrustedText('r@example.test'), references: ['<b@x>', '<a@x>'] };
  const { id } = insertMessage(db, 'primary', { contentKey: 'k', receivedAt: 1, size: 1, origin: 'live', parsed, inReplyTo: null, security: { level: 'none', codes: [], verifiedAuthentication: [] } });
  const read = (where: string) => db.prepare(`SELECT DISTINCT reply_to_address AS a, references_json AS r FROM messages WHERE ${where}`).all().map((r) => ({ ...r }));
  assert.deepEqual(read(`id < ${id}`), [{ a: null, r: null }]);
  assert.deepEqual(read(`id = ${id}`), [{ a: 'r@example.test', r: '["<b@x>","<a@x>"]' }]);
});
