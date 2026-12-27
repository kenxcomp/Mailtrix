import assert from 'node:assert/strict';
import test from 'node:test';
import { mail } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { answer, mailboxServer } from './harness.ts';
import { channels, hub } from './hub-harness.ts';
import { hourly, minute, model, question } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

test('E2E-05 a running daemon wakes to a single four-account briefing across all channels', bounded, async (t) => {
  const r = await hub(t, { startMs: Date.parse('2026-06-15T21:00:00Z') });
  const ids = ['primary', 'two', 'three', 'four'];
  const endpoints = [{ server: r.server, address: r.account.address }];
  for (const id of ids.slice(1)) {
    const { server, cert } = await mailboxServer(t);
    const address = `${id}@example.test`;
    await r.services.accounts.add({ ...r.account, id, address, host: server.host, port: server.port, trustedCertPem: cert.cert }, r.password);
    endpoints.push({ server, address });
  }
  const fake = await channels(t, r, 'minimal', ids);
  const http = await model(t, r);
  for (const id of ids.slice(1)) r.services.llm.assign(id, 'model');
  http.reply = (req) => ({ body: answer(req.body.includes('noteworthy')
    ? { noteworthy: false, text: 'No noteworthy items according to the model' }
    : { category: 'work', severity: 'important', summary: 'Status', reason: 'Status fixture', notify: false }) });
  r.services.instructions.set('Only alert on failures. Describe the previous night.');
  r.services.rules.add({ name: 'Keep exceptions', match: { subject_contains: 'Failure' }, action: { severity: 'urgent' } });
  r.services.schedules.add({ ...hourly, cron: '0 7 * * *', title: 'Morning briefing', channelIds: ['native', 'bot', 'team', 'hook'] });
  await r.engine.start();
  await r.clock.jump(9 * 60 * minute + 59 * minute);
  for (const [index, { server, address }] of endpoints.entries()) {
    server.inbox.append(mail({ to: address, date: r.clock.now(), subject: `Failure report ${ids[index]}` }), { internalDate: r.clock.now() });
  }
  await r.clock.jump(12 * minute);
  await eventually(() => fakesHaveReport(), 8000, 'one report at each fake channel');
  function fakesHaveReport() {
    return fake.webhook.requests.some(({ body }) => JSON.parse(body).kind === 'report')
      && fake.telegram.requests.some(({ body }) => body.includes('Morning briefing'))
      && fake.feishu.requests.some(({ body }) => body.includes('Morning briefing'))
      && r.notifier.delivered.some(({ kind }) => kind === 'report');
  }
  const result = r.services.schedules.get(hourly.id).lastRun;
  assert.deepEqual(result?.sections.map(({ accountId }) => accountId).sort(), [...ids].sort());
  assert.equal(result?.trigger, 'catch_up');
  assert.equal(r.rows('SELECT id FROM schedule_runs').length, 1);
  const prompts = http.requests.filter(({ body }) => body.includes('noteworthy')).map(({ body }) => question(body));
  assert.equal(prompts.length, 4);
  for (const prompt of prompts) {
    assert.match(prompt.system, /Describe the previous night/);
    assert.equal(ids.filter((id) => prompt.user.includes(`Failure report ${id}`)).length, 1);
  }
});
