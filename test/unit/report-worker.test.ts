import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { EngineCheckpoint } from '../../src/app/engine.ts';
import { FEISHU_URL, TELEGRAM_TOKEN, WEBHOOK_URL } from '../support/fake-channels.ts';
import { eventually } from '../support/system.ts';
import { HOUR, hubHome, reportDelivery, says, scheduleWorker } from './hub-support.ts';
import { imapHome } from './support.ts';

async function setup(t: TestContext, checkpoint?: Parameters<typeof reportDelivery>[1]) {
  const f = hubHome(t);
  const { worker } = scheduleWorker(f, { model: ({ accountId }) => says(`Look at https://evil.test/${accountId} @all\n/start`) });
  await f.services.channels.add({ id: 'hook', kind: 'webhook', content: 'full', accountIds: null }, { url: WEBHOOK_URL });
  await f.services.channels.add({ id: 'chat', kind: 'telegram', chatId: '5', content: 'metadata', minSeverity: 'urgent', accountIds: null }, { token: TELEGRAM_TOKEN });
  await f.services.channels.add({ id: 'bot', kind: 'feishu', content: 'minimal' }, { url: FEISHU_URL });
  f.services.schedules.add({ id: 'r', kind: 'briefing', title: 'Morning', cron: '0 * * * *', channelIds: ['native', 'hook', 'chat', 'bot'], accountIds: ['a'] });
  await f.clock.advance(HOUR);
  f.mail({ subject: 'Invoice @all www.pay.example' });
  await worker.workOff();
  return { ...f, ...reportDelivery(f, checkpoint) };
}

test('every channel gets one message with the text that it may show', async (t) => {
  const seen: string[] = [];
  const f = await setup(t, (name, { accountId, channelId, scheduleId }) => { seen.push(`${name} ${accountId}|${channelId} ${scheduleId}`); });
  for (const id of ['native', 'hook', 'chat', 'bot']) await f.delivery.deliver(id);
  assert.deepEqual(f.deliveries(), ['native sent - 1', 'hook sent - 1', 'chat sent - 1', 'bot sent - 1']);
  assert.deepEqual(['claimed', 'before_authorize', 'after_authorize', 'delivered'].map((point) => `report.${point} |native r`), seen.slice(0, 4));
  assert.deepEqual([f.notifier.delivered.length, f.notifier.delivered[0]!.body.endsWith('mailtrix schedule show r'), f.notifier.delivered[0]!.sound], [1, true, false]);
  const [hook, chat, bot] = f.requests.map(({ body }) => body);
  assert.deepEqual([hook!['version'], hook!['kind'], hook!['account_id'], hook!['body']], [2, 'report', null, 'Label a:\nLook at [link] @all\n/start']);
  assert.equal(chat!['text'], 'Morning\nLabel a: 1 mail\n- Invoice ＠all [link] — Alice');
  assert.deepEqual(bot!['content'], { text: 'Morning\nLabel a: 1 mail' });
  for (const id of ['native', 'hook', 'chat', 'bot']) await f.delivery.deliver(id);
  assert.equal(f.requests.length + f.notifier.delivered.length, 4);
  assert.doesNotMatch(f.rows('SELECT detail_json FROM audit_log').join('\n'), /Invoice|evil|Morning/);
});

test('a restriction while a report is on its way takes back its text', async (t) => {
  for (const id of ['native', 'hook']) {
    const f = await setup(t, (name) => { if (name === 'report.before_authorize') f.db.exec("UPDATE notifier_channels SET content = 'minimal'"); });
    await f.delivery.deliver(id);
    const bodies = [...f.notifier.delivered.map(({ body }) => body), ...f.requests.map(({ body }) => String(body['body']))];
    assert.deepEqual([bodies.length, /^Label a: 1 mail/.test(bodies[0]!)], [1, true]);
    assert.ok(f.deliveries().includes(`${id} sent - 1`));
  }
});

test('retries wait as those of alerts do, and a refusal is final', async (t) => {
  const f = await setup(t);
  f.state.http = () => ({ status: 503, headers: {}, body: '' });
  await f.delivery.deliver('hook');
  assert.equal(f.delivery.nextDue('hook'), f.now() + 30_000);
  await f.delivery.deliver('hook');
  assert.equal(f.requests.length, 1);
  await f.clock.advance(30_000);
  f.state.http = () => ({ status: 403, headers: {}, body: '' });
  await f.delivery.deliver('hook');
  assert.deepEqual([f.deliveries()[1], f.delivery.nextDue('hook')], ['hook failed channel_rejected 2', null]);
  f.notifier.outcome = () => { throw new Error('no'); };
  await f.delivery.deliver('native');
  assert.equal(f.deliveries()[0], 'native failed delivery_failed 3');
});

test('one pass and a daemon deliver what the schedules made, and a crash repeats it once at most', async (t) => {
  const f = await imapHome(t);
  f.services.schedules.add({ id: 'r', kind: 'briefing', cron: '@hourly' });
  f.receive({ subject: 'Overnight' });
  f.services.schedules.run('r');
  const reports = () => f.notifier.delivered.filter(({ kind }) => kind === 'report').length;
  for (let crash = 1; crash <= 2; crash += 1) {
    const engine = await f.engine({ checkpoint: (name: EngineCheckpoint) => { if (name === 'report.delivered') throw new Error('crash'); } });
    await assert.rejects(engine.runOnce({ force: true }), /crash/);
  }
  const engine = await f.engine();
  await engine.runOnce();
  assert.deepEqual([reports(), f.rows('SELECT state, reason FROM schedule_deliveries')], [2, ['failed crash_exhausted']]);
  await engine.start();
  f.receive({ subject: 'Later' });
  f.services.schedules.run('r');
  await eventually(async () => { await f.clock.advance(1_000); return reports() === 3; });
});
