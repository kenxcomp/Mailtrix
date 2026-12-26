import assert from 'node:assert/strict';
import { mkdirSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tryLock, waitForLock } from '../../src/app/lock.ts';
import { assertSafeHome, prepareHome } from '../../src/app/paths.ts';
import { dayBounds, localDay } from '../../src/digest/catalog.ts';
import { untrustedText as u } from '../../src/domain/text.ts';
import type { AccountConfig, ParsedMessage } from '../../src/domain/types.ts';
import { insertAccount } from '../../src/storage/accounts.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { MailStore, type BatchItem } from '../../src/storage/mail-store.ts';
import { nearestFirst } from '../../src/storage/messages.ts';
import { insertRule, loadRulebook } from '../../src/storage/rulebook.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { IS_UNREAD, IS_VISIBLE } from '../../src/storage/visibility.ts';
import { StaleAccountError, Writer } from '../../src/storage/writer.ts';
import { tempDir } from '../support/system.ts';

const NOW = Date.UTC(2026, 5, 15, 12);

const account: AccountConfig = {
  id: 'a', generation: 'g1', credentialRef: 'r1', label: 'A', provider: 'imap', address: 'a@example.test', host: 'h', port: 993, tlsMode: 'tls',
  trustedCertPem: null, username: 'a', pollSeconds: 120, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
};
const parsed: ParsedMessage = {
  status: 'ok', messageIdHeader: null, references: [], subject: u('s'), fromName: null, fromAddress: u('x@y.test'), replyToAddress: null, to: [], cc: [],
  sentAt: null, bodyText: u('b'), bodyMain: u('b'), hiddenTextRemoved: false, unchecked: 'none', links: [], attachments: [], authenticationResults: [], list: null, isBulk: false, priority: null,
};
const item = (uid: number, key: string, more: Partial<ParsedMessage> = {}, seen = false): BatchItem => ({
  uid,
  message: {
    contentKey: key, meta: { uid, size: 1, receivedAt: new Date(NOW), seen, flagged: false }, parsed: { ...parsed, ...more },
    inReplyTo: null, security: { level: 'none', codes: [], verifiedAuthentication: [] },
  },
});

function setup(t: test.TestContext) {
  const db = openDatabase(prepareHome(join(tempDir(t), 'home')), 'readwrite');
  t.after(() => db.close());
  immediate(db, () => {
    db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('r1', 'imap', 'active', 0)");
    insertAccount(db, account, ['INBOX'], NOW);
  });
  return { db, store: new MailStore(db, new Writer(db, () => {})), owner: { id: 'a', generation: 'g1' }, mailbox: 1 };
}
const ids = (db: ReturnType<typeof setup>['db'], where: string) => db.prepare(`SELECT id FROM messages m WHERE ${where} ORDER BY id`).all().map((r) => Number(r['id']));

test('rules are inserted at a position and shift later ones', (t) => {
  const { db } = setup(t);
  const add = (name: string, position?: number) => insertRule(db, { name, match: { is_bulk: true }, action: { mute: true }, ...(position ? { position } : {}) });
  add('a'); add('b'); add('c', 1); add('d', 99); add('e', 2);
  assert.deepEqual(loadRulebook(db).rules.map((r) => [r.position, r.name]), [[1, 'c'], [2, 'e'], [3, 'a'], [4, 'b'], [5, 'd']]);
});

test('a write for an old generation is refused and rolled back', async (t) => {
  const { db, store } = setup(t);
  await assert.rejects(store.mailboxFailed({ id: 'a', generation: 'old' }, 1, 'x'), StaleAccountError);
  assert.equal(db.prepare('SELECT error_code FROM mailboxes').get()!['error_code'], null);
});

test('only the newest epoch of a mailbox decides visibility and unread', async (t) => {
  const { db, store, owner, mailbox } = setup(t);
  const first = await store.startEpoch(owner, mailbox, { uidValidity: '1', lastUid: 0, backfillThrough: 1, since: 0 }, NOW);
  await store.commitBatch(owner, first, [item(1, 'k1'), item(2, 'k2')]);
  await store.activateEpoch(owner, first);
  const second = await store.startEpoch(owner, mailbox, { uidValidity: '2', lastUid: 0, backfillThrough: 1, since: 0 }, NOW);
  assert.equal(await store.commitBatch(owner, second, [item(1, 'k1', {}, true)]), 0);
  assert.deepEqual(ids(db, IS_VISIBLE), [1, 2]);
  assert.deepEqual(ids(db, IS_UNREAD), [2]);
  await store.applyExistence(owner, second.id, new Set(), NOW);
  assert.deepEqual(ids(db, IS_VISIBLE), [2], 'the old live location does not count next to a newer removed one');
  await store.applyExistence(owner, second.id, new Set([1]), NOW);
  await store.activateEpoch(owner, second);
  assert.deepEqual(ids(db, IS_VISIBLE), [1]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM mailbox_epochs').get()!['n'], 1);
});

test('returning to a stored UIDVALIDITY keeps its cursor and drops the unfinished epoch', async (t) => {
  const { store, owner, mailbox } = setup(t);
  const first = await store.startEpoch(owner, mailbox, { uidValidity: '1', lastUid: 7, backfillThrough: 7, since: 0 }, NOW);
  await store.activateEpoch(owner, first);
  await store.startEpoch(owner, mailbox, { uidValidity: '2', lastUid: 0, backfillThrough: 3, since: 0 }, NOW);
  assert.equal((await store.resumeEpoch(owner, mailbox, '1'))?.lastUid, 7);
  assert.equal(store.currentEpoch(mailbox)?.id, first.id);
  assert.equal(await store.resumeEpoch(owner, mailbox, '2'), null);
});

test('origin follows the backfill range and the receive time', async (t) => {
  const { db, store, owner, mailbox } = setup(t);
  const epoch = await store.startEpoch(owner, mailbox, { uidValidity: '1', lastUid: 0, backfillThrough: 1, since: 0 }, NOW);
  const old = item(3, 'k3');
  old.message!.meta.receivedAt = new Date(NOW - 25 * 3_600_000);
  await store.commitBatch(owner, epoch, [item(1, 'k1'), item(2, 'k2'), old]);
  assert.deepEqual(db.prepare('SELECT origin FROM messages ORDER BY id').all().map((r) => r['origin']), ['backfill', 'live', 'backfill']);
  assert.equal(store.currentEpoch(mailbox)?.lastUid, 3);
});

test('threads: nearest reference first, late parents join, reused ids do not', async (t) => {
  const { db, store, owner, mailbox } = setup(t);
  const epoch = await store.startEpoch(owner, mailbox, { uidValidity: '1', lastUid: 0, backfillThrough: 0, since: 0 }, NOW);
  const add = async (uid: number, id: string, references: string[] = []) => {
    await store.commitBatch(owner, epoch, [item(uid, `k${uid}`, { messageIdHeader: id, references })]);
    return Number(db.prepare('SELECT thread_id FROM messages ORDER BY id DESC LIMIT 1').get()!['thread_id']);
  };
  const a = await add(1, '<a>');
  const b = await add(2, '<b>');
  assert.notEqual(a, b);
  assert.equal(await add(3, '<c>', ['<a>', '<b>']), b);
  assert.notEqual(await add(4, '<a>'), a, 'a reused id starts its own thread');
  const child = await add(5, '<child>', ['<parent>']);
  assert.equal(await add(6, '<parent>'), child);
  assert.deepEqual(nearestFirst(['1', '2', '3'], '1'), ['3', '2', '1']);
});

test('fetch failures inside a batch are noted but not counted', async (t) => {
  const { store, owner, mailbox } = setup(t);
  const epoch = await store.startEpoch(owner, mailbox, { uidValidity: '1', lastUid: 0, backfillThrough: 0, since: 0 }, NOW);
  await store.recordFetchFailure(owner, epoch.id, 4, false);
  assert.equal(store.failures(epoch.id).get(4), 0);
  await store.recordFetchFailure(owner, epoch.id, 4, true);
  assert.equal(store.failures(epoch.id).get(4), 1);
  await store.recordFetchFailure(owner, epoch.id, 5, true);
  assert.equal(store.failures(epoch.id).get(5), 1, 'the first failure counts when the message was loaded alone');
  await store.commitBatch(owner, epoch, [item(4, 'k'), item(5, 'l')]);
  assert.equal(store.failures(epoch.id).size, 0);
});

test('local days follow the calendar', () => {
  const { start, end } = dayBounds('2026-06-15');
  assert.equal(localDay(new Date(start)), '2026-06-15');
  assert.equal(localDay(new Date(end - 1)), '2026-06-15');
  assert.equal(localDay(new Date(end)), '2026-06-16');
  assert.throws(() => dayBounds('2026-02-30'), { code: 'invalid_input' });
});

test('an iCloud home is refused through links and other spellings', (t) => {
  const user = tempDir(t);
  const cloud = join(user, 'Library', 'Mobile Documents');
  mkdirSync(cloud, { recursive: true });
  symlinkSync(cloud, join(user, 'link'));
  for (const path of [cloud, join(cloud, 'x', 'y'), join(user, 'link', 'new'), join(user, 'library', 'mobile documents', 'x')]) {
    assert.throws(() => assertSafeHome(path, user), { code: 'unsafe_home' }, path);
  }
  assertSafeHome(join(user, 'Library', 'Mobile Documents Backup'), user);
});

test('a lock has one holder at a time', async (t) => {
  const home = tempDir(t);
  const lock = tryLock(home, 'x.lock.db');
  assert.ok(lock);
  assert.equal(statSync(join(home, 'x.lock.db')).mode & 0o777, 0o600);
  assert.equal(tryLock(home, 'x.lock.db'), null);
  await assert.rejects(waitForLock(home, 'x.lock.db', 60), { code: 'conflict' });
  const waiting = waitForLock(home, 'x.lock.db', 5000);
  lock.release();
  (await waiting).release();
});
