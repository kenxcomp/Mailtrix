import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { gmailHome } from './support.ts';

/** A Gmail account whose login can be refused for good and repaired by another process, all in one generation. */
async function setup(t: test.TestContext) {
  const f = await gmailHome(t);
  const generation = () => f.rows('SELECT generation FROM accounts')[0];
  const original = generation();
  return {
    ...f,
    refuse: () => {
      f.oauth.expireAccess();
      f.oauth.host.intercept = () => ({ status: 400, json: { error: 'invalid_grant' } });
    },
    repair: async () => {
      f.oauth.host.intercept = () => undefined;
      await f.services.accounts.test('a');
      assert.equal(f.status(), 'ok -');
      assert.equal(generation(), original);
    },
    notices: () => f.rows("SELECT channel, state, coalesce(reason, '-') FROM notifications WHERE kind = 'system' ORDER BY id"),
  };
}

test('the daemon goes on by itself when another process repaired the login', async (t) => {
  const f = await setup(t);
  const engine = await f.engine();
  await engine.start();
  await eventually(() => f.rows('SELECT last_success_at FROM account_status WHERE last_success_at IS NOT NULL').length === 1);
  f.refuse();
  await f.clock.advance(120_000);
  await eventually(() => f.status() === 'auth_failed auth_failed' && f.notifier.delivered.length === 1);
  const requests = f.net.sent.length;
  for (let i = 0; i < 10; i += 1) await f.clock.advance(60_000);
  assert.equal(f.net.sent.length, requests);

  await f.repair();
  f.gmail.deliver(mail({ subject: 'after the repair' }));
  await f.clock.advance(5_000);
  await eventually(() => f.visible().includes('after the repair'));
});

test('each failure of one generation is announced once per channel, whether the notice before was sent or withdrawn', async (t) => {
  const f = await setup(t);
  const channels = await FakeChannels.start(f.net);
  await f.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  const engine = await f.engine();
  await engine.runOnce();
  channels.webhook.intercept = () => ({ status: 503 });
  f.refuse();
  for (let i = 0; i < 2; i += 1) assert.equal((await engine.runOnce({ force: true })).accounts[0]?.errorCode, 'auth_failed');
  assert.deepEqual(f.notices().sort(), ['hook pending -', 'native sent -']);

  await f.repair();
  assert.deepEqual(f.notices().sort(), ['hook suppressed obsolete', 'native sent -']);
  channels.webhook.intercept = () => undefined;
  f.refuse();
  for (let i = 0; i < 2; i += 1) assert.equal((await engine.runOnce({ force: true })).accounts[0]?.errorCode, 'auth_failed');
  assert.deepEqual(f.notices().sort(), ['hook sent -', 'hook suppressed obsolete', 'native sent -', 'native sent -']);
  assert.deepEqual([f.notifier.delivered.length, channels.webhook.requests.length], [2, 2]);
  // A receiver that knows the first id must still show the second notice.
  assert.equal(new Set(channels.webhook.requests.map(({ headers }) => headers['x-mailtrix-id'])).size, 2);
});

test('a notice that was being sent in a crash is not repeated for the next failure', async (t) => {
  const f = await setup(t);
  await (await f.engine()).runOnce();
  f.refuse();
  const doomed = await f.engine({ checkpoint: (name) => { if (name === 'notify.claimed') throw new Error('crash'); } });
  await assert.rejects(doomed.runOnce({ force: true }), /crash/);
  assert.deepEqual(f.notices(), ['native sending -']);
  await f.repair();
  f.refuse();
  const engine = await f.engine();
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.errorCode, 'auth_failed');
  assert.deepEqual(f.notices(), ['native suppressed obsolete', 'native sent -']);
  assert.equal(f.notifier.delivered.length, 1);
});
