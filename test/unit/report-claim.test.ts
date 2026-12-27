import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { WEBHOOK_URL } from '../support/fake-channels.ts';
import { recoverReports } from '../../src/storage/report-claim.ts';
import { HOUR, hubHome, reportDelivery, says, scheduleWorker } from './hub-support.ts';

/** One finished run with a section of `a` that matters and one of `b` that does not, unless `always`. */
async function setup(t: TestContext, { always = false }: { always?: boolean } = {}) {
  const f = hubHome(t);
  const { worker } = scheduleWorker(f, { model: ({ accountId }) => says(`about ${accountId}`, accountId === 'a') });
  await f.services.channels.add({ id: 'hook', kind: 'webhook', content: 'full', accountIds: null }, { url: WEBHOOK_URL });
  f.services.schedules.add({ id: 'r', kind: 'briefing', cron: '0 * * * *', channelIds: ['native', 'hook'], ...(always ? { always } : {}) });
  await f.clock.advance(HOUR);
  f.mail();
  f.mail({ account: 'b' });
  await worker.workOff();
  const d = reportDelivery(f);
  const claimed = async (channel = 'hook') => { const found = await d.store.claim(channel); return found?.kind === 'claimed' ? found.parts.map(({ section }) => section.accountId).join(' ') : found?.kind ?? null; };
  return { ...f, ...d, claimed };
}

test('a claim holds the accounts that are in the schedule and in the channel now, if one of them is noteworthy', async (t) => {
  const f = await setup(t);
  assert.deepEqual([await f.claimed(), await f.claimed(), await f.claimed('native')], ['a b', null, 'a b']);
  const g = await setup(t, { always: true });
  assert.equal(await g.claimed('native'), 'a b');
  g.services.channels.update('hook', { accountIds: ['b'] });
  assert.equal(await g.claimed(), 'b');
  assert.deepEqual(g.deliveries(), ['native sending - 1', 'hook sending - 1']);
});

test('a delivery without a noteworthy account that both cover ends as obsolete', async (t) => {
  const f = await setup(t);
  f.services.channels.update('hook', { accountIds: ['b'] });
  assert.deepEqual([await f.claimed(), await f.claimed()], ['suppressed', null]);
  await f.services.accounts.remove('a');
  assert.equal(await f.claimed('native'), 'suppressed');
  assert.deepEqual(f.deliveries(), ['native suppressed obsolete 0', 'hook suppressed obsolete 0']);
});

test('disabling or removing a channel, or taking all accounts of the report from it, withdraws at once', async (t) => {
  for (const change of [
    async (f: Awaited<ReturnType<typeof setup>>) => { f.services.channels.setEnabled('hook', false); f.services.channels.setEnabled('hook', true); },
    async (f: Awaited<ReturnType<typeof setup>>) => { f.services.channels.update('hook', { accountIds: [] }); f.services.channels.update('hook', { accountIds: null }); },
    async (f: Awaited<ReturnType<typeof setup>>) => { await f.services.channels.remove('hook'); await f.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL }); },
  ]) {
    for (const isTaken of [false, true]) {
      const f = await setup(t);
      if (isTaken) await f.claimed();
      await change(f);
      assert.deepEqual([await f.claimed(), f.deliveries()[1]], [null, `hook suppressed obsolete ${isTaken ? 1 : 0}`]);
    }
  }
  const f = await setup(t);
  f.services.channels.update('native', { content: 'minimal' });
  assert.equal(await f.claimed('native'), 'a b', 'less content is no reason to withdraw, because the text is made later');
});

test('the last check compares all that the text was made of', async (t) => {
  const f = await setup(t);
  for (const change of [
    "UPDATE notifier_channels SET credential_ref = 'other' WHERE id = 'hook'", "UPDATE notifier_channels SET content = 'minimal' WHERE id = 'hook'",
    "UPDATE notifier_channels SET account_ids = '[\"a\"]' WHERE id = 'hook'", "UPDATE accounts SET generation = 'next' WHERE id = 'a'",
  ]) {
    const found = await f.store.claim('hook');
    assert.ok(found?.kind === 'claimed');
    f.db.exec('PRAGMA foreign_keys = OFF');
    f.db.exec(change);
    assert.equal(await f.store.authorize(found), false, change);
    assert.equal(f.deliveries()[1], 'hook pending - 0');
  }
  f.db.exec("UPDATE accounts SET generation = 'next' WHERE id = 'b'");
  const found = await f.store.claim('hook');
  assert.ok(found?.kind === 'claimed');
  assert.equal(await f.store.authorize(found), true);
  assert.deepEqual(f.rows("SELECT account_id, detail_json FROM audit_log WHERE event = 'channel.request'"), ['- {"channel":"hook","kind":"webhook","content":"minimal","run":1}']);
  f.services.channels.setEnabled('hook', false);
  assert.equal(await f.store.authorize(found), false);
  assert.equal(f.deliveries()[1], 'hook suppressed obsolete 1');
  const native = await f.store.claim('native');
  assert.ok(native?.kind === 'claimed');
  f.db.exec("UPDATE notifier_channels SET content = 'minimal' WHERE id = 'native'");
  assert.equal(await f.store.authorize(native), false, 'the native channel too');
});

test('an interrupted delivery is made once more, and only once', async (t) => {
  const f = await setup(t);
  await f.claimed();
  recoverReports(f.db);
  assert.equal(f.deliveries()[1], 'hook pending - 1');
  await f.claimed();
  recoverReports(f.db);
  assert.deepEqual([f.deliveries(), await f.claimed()], [['native pending - 0', 'hook failed crash_exhausted 2'], null]);
});
