import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { FakeChannels, FEISHU_URL, WEBHOOK_URL } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { eventually, tempDir } from '../support/system.ts';
import { bounded, cycle } from './harness.ts';
import { syncOnce } from '../../src/daemon/run.ts';
import { writeRig } from './write-harness.ts';
import { vendorRig } from './vendor-harness.ts';

test('NOTE-05 one atomic notice batch survives a crash between channels and a backwards clock', bounded, async (t) => {
  const r = vendorRig(t, { kenotexDir: join(tempDir(t), 'Kenotex') });
  const { oauth, api } = await r.gmail();
  const channels = await FakeChannels.start(r.net);
  await r.add(oauth, api.address);
  await r.services.channels.add({ id: 'hook', kind: 'webhook', accountIds: ['gmail'], content: 'full' }, { url: WEBHOOK_URL });
  await r.services.channels.add({ id: 'chat', kind: 'feishu', accountIds: ['gmail'], content: 'full' }, { url: FEISHU_URL });
  let crashOnNext = false;
  const crash = new Error('notice recovery barrier');
  const engine = await r.engine({ checkpoint: async (name) => {
    if (!crashOnNext || name !== 'notify.before_authorize') return;
    // The channels deliver at the same time. The other ones wait here until the native one is done.
    await eventually(() => r.rows("SELECT id FROM notifications WHERE topic='approval_waiting' AND state='sent'").length > 0);
    throw crash;
  } });
  api.deliver(mail({ to: api.address, subject: 'NOTICE_SUBJECT_CANARY', text: 'NOTICE_BODY_CANARY' }));
  await cycle(engine, 'gmail');
  await r.login(oauth, (login) => r.services.accounts.setWritePolicy('gmail', 'triage_actions', { login, confirm: async () => 'gmail' }));
  const message = String(r.rows('SELECT id FROM messages')[0]?.id);
  r.services.mail.label(message, 'First');
  r.services.mail.label(message, 'Second');
  crashOnNext = true;
  await assert.rejects(engine.runOnce({ force: true }), (error) => error === crash);
  await engine.stop();
  const notices = () => r.rows("SELECT channel, state, dedup_key FROM notifications WHERE topic='approval_waiting' ORDER BY id");
  assert.deepEqual(new Set(notices().map(({ channel }) => channel)), new Set(['native', 'hook', 'chat']));
  const first = notices().map(({ dedup_key }) => dedup_key);
  const recovered = await r.engine();
  await cycle(recovered, 'gmail');
  assert.deepEqual(notices().map(({ dedup_key }) => dedup_key), first);
  r.services.mail.label(message, 'Third');
  await cycle(recovered, 'gmail');
  assert.equal(notices().length, 3);
  // A clock that was set back does not make the pause longer. What was counted is not counted again.
  await r.clock.jump(-1000);
  await cycle(recovered, 'gmail');
  assert.equal(notices().length, 6);
  await r.clock.advance(601_001);
  await cycle(recovered, 'gmail');
  assert.equal(notices().length, 6);
  for (const requests of [channels.webhook.requests, channels.feishu.requests]) {
    const observed = requests.filter(({ body }) => body.includes('mailtrix approval list'));
    assert.ok(observed.some(({ body }) => body.includes('2 requests')));
    assert.equal(observed.filter(({ body }) => /(?<!\d)1 request/.test(body)).length, 1);
    assert.ok(observed.every(({ body }) => !/NOTICE_(SUBJECT|BODY)_CANARY/.test(body)));
  }
});

test('NOTE-05 repeated sync-once runs recover a persisted batch and respect the 10-minute due time', bounded, async (t) => {
  const r = await writeRig(t);
  const source = await r.receive({ subject: 'NOTICE_SUBJECT_SYNC', text: 'NOTICE_BODY_SYNC' });
  await r.policy('triage_actions');
  const deps = { home: r.home, clock: r.clock, credentials: r.credentials, kenotexDir: r.kenotexDir, notifier: r.notifier };
  const crash = new Error('Sync-once stopped before delivering notice');
  r.services.mail.label(source.id, 'First');
  r.services.mail.label(source.id, 'Second');
  await assert.rejects(syncOnce({ ...deps, checkpoint: (point) => { if (point === 'notify.claimed') throw crash; } }),
    (error) => error === crash);
  await syncOnce(deps);
  const expressions = () => r.notifier.delivered.filter(({ kind, body }) => kind === 'system' && body.includes('mailtrix approval list'));
  assert.equal(expressions().length, 1);
  assert.match(expressions()[0]!.body, /2 requests/);
  r.services.mail.label(source.id, 'Third');
  await syncOnce(deps);
  await r.clock.advance(599_999);
  await syncOnce(deps);
  assert.equal(expressions().length, 1);
  await r.clock.advance(1);
  await syncOnce(deps);
  assert.equal(expressions().length, 2);
  assert.match(expressions()[1]!.body, /1 request/);
  assert.ok(expressions().every(({ body, title }) => !/NOTICE_(BODY|SUBJECT)_SYNC/.test(body + title)));
});
