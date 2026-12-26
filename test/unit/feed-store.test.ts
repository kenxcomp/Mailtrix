import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createMessageReader } from '../../src/app/message-reader.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { createContentParser } from '../../src/content/parser.ts';
import type { FeedItem, FeedState, OAuthAccountConfig } from '../../src/domain/types.ts';
import { createStaticSecurityAnalyzer } from '../../src/security/analyzer.ts';
import { insertAccount } from '../../src/storage/accounts.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FeedStorage, isWanted } from '../../src/storage/feed-store.ts';
import { isOutsideInbox } from '../../src/storage/source-messages.ts';
import { IS_VISIBLE } from '../../src/storage/visibility.ts';
import { Writer } from '../../src/storage/writer.ts';
import { mail } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';

const DAY = 86_400_000;
const NOW = 100 * DAY;
const SINCE = NOW - 14 * DAY;

/** An account whose mailboxes are named like their remote ids. Every mailbox has an epoch with an open first listing. */
async function setup(t: test.TestContext, mailboxes: string[]) {
  const db = openDatabase(prepareHome(join(tempDir(t), 'home')), 'readwrite');
  const parser = createContentParser();
  t.after(async () => { await parser.close(); db.close(); });
  const account: OAuthAccountConfig = {
    id: 'a', generation: 'g', credentialRef: 'r', label: 'A', provider: 'outlook', address: 'user@example.test', clientId: 'c', tenant: 'common', remoteIdentity: null,
    pollSeconds: 120, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
  };
  db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('r', 'oauth', 'active', 0)");
  insertAccount(db, account, mailboxes, NOW);
  const store = new FeedStorage(db, new Writer(db, () => {}), 'graph');
  const epochs: number[] = [];
  for (const { id, path } of store.mailboxes('a')) epochs.push((await store.openEpoch(account, id, { remoteMailboxId: path, cursor: 'c', since: SINCE, liveAfter: NOW }, NOW)).id);
  const { read } = createMessageReader(parser, createStaticSecurityAnalyzer());
  return {
    db, store, account, epochs,
    page: (epochId: number, items: FeedItem[], done = true) => store.commitPage(account, epochId, { items, next: 'c', done }),
    /** Loads what is pending and publishes removals, as the end of a cycle does. */
    finishCycle: async () => {
      const pending = store.toLoad('a');
      for (const { remoteId } of pending) {
        const message = await read(Buffer.from(mail({ subject: remoteId })), true, account);
        await store.commitMessages(account, [{ remoteId, size: null, message }]);
      }
      await store.publishRemovals(account, [], NOW);
      return pending.map(({ remoteId }) => remoteId);
    },
    visible: () => db.prepare(`SELECT subject FROM messages m WHERE ${IS_VISIBLE} ORDER BY m.id`).all().map((row) => row['subject']),
    item: (epochId: number, remoteId: string) => {
      const row = db.prepare('SELECT state, round, position FROM remote_items WHERE epoch_id = ? AND remote_id = ?').get(epochId, remoteId);
      return row && Object.values(row).join(' ');
    },
  };
}
const state = (age: number, ...mailboxIds: string[]): FeedState => ({ threadId: null, receivedAt: new Date(NOW - age), size: null, seen: false, flagged: false, mailboxIds });

/** `old` is left out of A by the limit for old mail, although it is inside the window. */
async function withSkipped(t: test.TestContext) {
  const f = await setup(t, ['A', 'B']);
  const [a, b] = f.epochs as [number, number];
  await f.page(a, [{ id: 'new', state: state(DAY, 'A') }, { id: 'old', state: state(2 * DAY, 'A') }]);
  await f.page(b, []);
  for (const epoch of f.epochs) await f.store.finishByTime(f.account, epoch, 1);
  assert.deepEqual(await f.finishCycle(), ['new']);
  assert.equal(f.store.row(a, 'old')?.state, 'skipped');
  return { ...f, a, b };
}

test('a skipped message stays skipped when it leaves the mailbox and comes back', async (t) => {
  for (const left of [state(2 * DAY, 'elsewhere'), null]) {
    const f = await withSkipped(t);
    await f.store.settle(f.account, 'old', left);
    assert.equal(f.store.row(f.a, 'old')?.state, 'skipped');
    await f.page(f.a, [{ id: 'old', state: null }]);
    assert.deepEqual(f.store.toCheck('a'), []);
    // Another mailbox names it as well, but it is only in A.
    await f.page(f.b, [{ id: 'old', state: null }]);
    await f.store.settle(f.account, 'old', state(2 * DAY, 'A'));
    assert.deepEqual(await f.finishCycle(), []);
    assert.deepEqual(f.visible(), ['new']);
  }
});

test('a skipped message is loaded in another mailbox and does not disappear when it moves back', async (t) => {
  const f = await withSkipped(t);
  for (const [box, epoch, other] of [['B', f.b, f.a], ['A', f.a, f.b]] as const) {
    await f.page(f.b, [{ id: 'old', state: null }]);
    await f.store.settle(f.account, 'old', state(2 * DAY, box));
    assert.equal(f.store.row(other, 'old')?.state, box === 'B' ? 'skipped' : 'absent');
    assert.deepEqual(await f.finishCycle(), ['old']);
    assert.equal(f.store.row(epoch, 'old')?.state, 'stored');
    assert.deepEqual(f.visible(), ['new', 'old']);
  }
});

test('a skipped message that was loaded elsewhere shows up again wherever it returns', async (t) => {
  const f = await withSkipped(t);
  const settle = async (...boxes: string[]) => {
    await f.page(f.b, [{ id: 'old', state: null }]);
    await f.store.settle(f.account, 'old', state(2 * DAY, ...boxes));
    await f.finishCycle();
    return f.visible();
  };
  assert.deepEqual(await settle('B'), ['new', 'old']);
  assert.deepEqual(await settle('elsewhere'), ['new']);
  assert.deepEqual(await settle('A'), ['new', 'old']);
});

test('a message counts as outside the inbox only if the inbox would show it otherwise', async (t) => {
  const f = await setup(t, ['INBOX', 'B']);
  const [inbox, b] = f.epochs as [number, number];
  const ages = { both: DAY, labelled: 2 * DAY, limited: 3 * DAY, ancient: 20 * DAY };
  const outside = () => Object.keys(ages).filter((subject) => isOutsideInbox(f.db, Number(f.db.prepare('SELECT id FROM messages WHERE subject = ?').get(subject)?.['id']), subject));
  // B goes further back than the inbox.
  f.db.prepare('UPDATE mailbox_epochs SET since = 0 WHERE id = ?').run(b);
  await f.page(b, [
    { id: 'both', state: state(ages.both, 'INBOX', 'B') }, { id: 'labelled', state: state(ages.labelled, 'B') },
    { id: 'limited', state: state(ages.limited, 'INBOX', 'B') }, { id: 'ancient', state: state(ages.ancient, 'INBOX', 'B') },
  ]);
  await f.store.finishByTime(f.account, b, 10);
  await f.page(inbox, [{ id: 'both', state: state(ages.both, 'INBOX', 'B') }, { id: 'limited', state: state(ages.limited, 'INBOX', 'B') }, { id: 'ancient', state: state(ages.ancient, 'INBOX', 'B') }]);
  assert.deepEqual(outside(), [], 'still being listed');
  await f.store.finishByTime(f.account, inbox, 1);
  await f.finishCycle();
  assert.deepEqual([f.item(inbox, 'limited')?.split(' ')[0], f.item(inbox, 'ancient')], ['skipped', undefined]);
  assert.deepEqual(outside(), ['labelled']);
  await f.page(b, [{ id: 'both', state: null }]);
  await f.page(inbox, [{ id: 'both', state: null }]);
  assert.deepEqual(outside(), ['labelled'], 'a change that was not read yet');
  await f.store.settle(f.account, 'both', state(ages.both, 'B'));
  await f.finishCycle();
  assert.deepEqual(outside(), ['both', 'labelled']);
});

test('mail that was accepted is loaded although the window has moved on', async (t) => {
  const f = await setup(t, ['A']);
  const epoch = f.epochs[0]!;
  await f.page(epoch, [{ id: 'wanted', state: state(13 * DAY, 'A') }]);
  await f.store.finishByTime(f.account, epoch, 500);
  await f.store.relist(f.account, epoch, { cursor: 'c', since: NOW - 10 * DAY, liveAfter: NOW });
  await f.page(epoch, []);
  await f.store.settle(f.account, 'wanted', state(13 * DAY, 'A'));
  assert.deepEqual(await f.finishCycle(), ['wanted']);
});

test('mail that left before it was loaded is judged by the window of the day it returns', async (t) => {
  const f = await setup(t, ['A']);
  const epoch = f.epochs[0]!;
  await f.page(epoch, [{ id: 'old', state: state(13 * DAY, 'A') }]);
  await f.store.finishByTime(f.account, epoch, 500);
  await f.store.settle(f.account, 'old', state(13 * DAY, 'elsewhere'));
  await f.store.relist(f.account, epoch, { cursor: 'c', since: NOW - 10 * DAY, liveAfter: NOW });
  await f.page(epoch, []);
  await f.page(epoch, [{ id: 'old', state: null }]);
  await f.store.settle(f.account, 'old', state(13 * DAY, 'A'));
  assert.deepEqual(await f.finishCycle(), []);
  assert.equal(f.store.row(epoch, 'old')?.state, 'skipped');
});

test('a listing applies the window to an unknown message although its row exists', async (t) => {
  const f = await setup(t, ['A']);
  const epoch = f.epochs[0]!;
  await f.page(epoch, [{ id: 'known', state: state(13 * DAY, 'A') }]);
  await f.store.finishByTime(f.account, epoch, 500);
  assert.deepEqual(await f.finishCycle(), ['known']);
  // `known` was loaded and has left, `wanted` waits, `left` and `named` were only heard of.
  await f.page(epoch, ['known', 'wanted', 'left', 'named'].map((id) => ({ id, state: null })));
  await f.store.settle(f.account, 'known', state(13 * DAY, 'elsewhere'));
  await f.store.settle(f.account, 'wanted', state(13 * DAY, 'A'));
  await f.store.settle(f.account, 'left', state(20 * DAY, 'elsewhere'));
  await f.store.publishRemovals(f.account, [], NOW);
  assert.deepEqual(['known', 'wanted', 'left', 'named'].map((id) => f.store.row(epoch, id)?.state), ['absent', 'pending', 'absent', 'check']);

  await f.store.relist(f.account, epoch, { cursor: 'c', since: NOW - 10 * DAY, liveAfter: NOW });
  const listed = (id: string, age: number) => ({ id, state: state(age, 'A') });
  await f.page(epoch, [listed('left', 20 * DAY), listed('named', 20 * DAY), listed('unheard', 20 * DAY), listed('wanted', 13 * DAY), listed('known', 13 * DAY)]);
  assert.deepEqual(['left', 'named', 'unheard', 'wanted', 'known'].map((id) => f.item(epoch, id)), ['skipped 2 1', 'skipped 2 2', undefined, 'pending 2 3', 'pending 2 4']);
});

test('waiting mail that was accepted stays so after a second look by a later window', async (t) => {
  const f = await setup(t, ['A', 'B']);
  const [a, b] = f.epochs as [number, number];
  const wanted = state(13 * DAY, 'A');
  await f.page(a, ['settled', 'listed'].map((id) => ({ id, state: wanted })));
  await f.page(b, []);
  for (const epoch of f.epochs) await f.store.finishByTime(f.account, epoch, 500);
  await f.store.relist(f.account, a, { cursor: 'c', since: NOW - 10 * DAY, liveAfter: NOW });
  await f.page(a, [], false);
  for (const id of ['settled', 'listed']) {
    await f.store.settle(f.account, id, wanted);
    assert.equal(f.store.row(a, id)?.state, 'pending');
  }
  // Another mailbox names the one, and a later page of the same listing the other.
  await f.page(b, [{ id: 'settled', state: null }]);
  await f.store.settle(f.account, 'settled', wanted);
  await f.page(a, [{ id: 'listed', state: wanted }], false);
  assert.deepEqual(['settled', 'listed'].map((id) => f.store.row(a, id)?.state), ['pending', 'pending']);
  assert.deepEqual((await f.finishCycle()).sort(), ['listed', 'settled']);
});

test('the window decides only about mail that was not accepted before', () => {
  const inside = { known: false, receivedAt: SINCE, since: SINCE };
  const outside = { ...inside, receivedAt: SINCE - 1 };
  const accepted = ['check', 'pending', 'stored', 'absent', 'skipped'].flatMap((item) => [null, 1].flatMap((receivedAt) => {
    const row = { state: item, received_at: receivedAt };
    assert.equal(isWanted(row, inside), true);
    assert.equal(isWanted(row, { ...outside, known: true }), true);
    return isWanted(row, outside) ? [`${item} ${receivedAt}`] : [];
  }));
  assert.deepEqual(accepted, ['check 1', 'pending 1']);
  assert.deepEqual([inside, outside, { ...outside, known: true }].map((message) => isWanted(undefined, message)), [true, false, true]);
});
