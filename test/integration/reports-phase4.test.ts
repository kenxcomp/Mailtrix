import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { EGRESS_POLICIES } from '../../src/domain/contracts/enums.ts';
import { answer } from './harness.ts';
import { channels, hub } from './hub-harness.ts';
import { hourly, model, question } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

for (const local of [true, false]) {
  for (const policy of EGRESS_POLICIES) {
    test(`REPORT-01 ${policy} with a ${local ? 'local' : 'cloud'} model`, bounded, async (t) => {
      const r = await hub(t);
      r.services.accounts.setPolicy(r.account.id, policy);
      const http = await model(t, r, { local });
      await r.receive({ subject: 'Egress subject', text: 'An egress body marker.' });
      const prior = http.requests.length;
      http.reply = () => ({ body: answer({ noteworthy: true, text: 'Report answer' }) });
      r.services.schedules.add(hourly);
      const outcome = await r.services.schedules.preview(hourly.id);
      assert.equal(outcome.state, 'done');
      const reportRequests = http.requests.slice(prior);
      if (!local && policy === 'local_only') {
        assert.deepEqual(reportRequests, []);
        assert.equal(outcome.sections[0]?.engine, 'template');
      } else {
        assert.equal(reportRequests.length, 1);
        const prompt = question(reportRequests[0]!.body);
        assert.match(prompt.user, /Egress subject/);
        if (!local && policy === 'cloud_metadata') assert.doesNotMatch(prompt.user, /egress body marker|model summary/);
        else assert.match(prompt.user, /egress body marker/);
        assert.equal(outcome.sections[0]?.engine, 'llm');
      }
    });
  }
}

for (const level of ['minimal', 'metadata', 'full'] as const) {
  test(`REPORT-02 ${level} channels carry the expected data and webhook versions and signatures`, bounded, async (t) => {
    const r = await hub(t);
    const fakes = await channels(t, r, level);
    const http = await model(t, r);
    await r.receive({ subject: 'Report subject marker', text: 'Body marker' });
    http.reply = () => ({ body: answer({ noteworthy: true, text: 'Report model marker\nhttps://example.test/path\n@everyone' }) });
    r.services.schedules.add({ ...hourly, title: 'Morning report', channelIds: ['native', 'hook', 'bot', 'team'] });
    r.services.schedules.run(hourly.id);
    await r.run();
    assert.equal(r.notifier.delivered.filter(({ kind }) => kind === 'report').length, 1);
    assert.ok(r.notifier.delivered.filter(({ kind }) => kind === 'report').some(({ body }) => body.includes('mailtrix schedule show morning')));
    assert.equal(fakes.webhook.requests.length, 2);
    const alert = fakes.webhook.requests[0]!;
    const alertBody = JSON.parse(alert.body);
    assert.deepEqual([alertBody.version, alertBody.kind, alertBody.account_id], [1, 'message', r.account.id]);
    assert.deepEqual(Object.keys(alertBody).sort(), ['account_id', 'account_label', 'body', 'created_at', 'id', 'kind', 'severity', 'title', 'version']);
    assert.equal(alert.headers['x-mailtrix-signature'], 'v1=' + createHmac('sha256', 'fixture signing secret')
      .update(alert.headers['x-mailtrix-timestamp'] + '.' + alert.body).digest('hex'));
    const hook = fakes.webhook.requests[1]!;
    const web = JSON.parse(hook.body);
    assert.deepEqual([web.version, web.kind, web.account_id, web.account_label], [2, 'report', null, null]);
    const timestamp = hook.headers['x-mailtrix-timestamp'];
    assert.equal(hook.headers['x-mailtrix-signature'], 'v1=' + createHmac('sha256', 'fixture signing secret').update(timestamp + '.' + hook.body).digest('hex'));
    assert.equal(fakes.telegram.requests.length, 2);
    assert.equal(fakes.feishu.requests.length, 2);
    const telegram = JSON.parse(fakes.telegram.requests[1]!.body);
    const feishu = JSON.parse(fakes.feishu.requests[1]!.body);
    assert.equal(telegram.disable_notification, true);
    assert.ok(web.body.length <= 8000 && telegram.text.length <= 4000 && feishu.content.text.length <= 4000);
    for (const body of [web.body, telegram.text, feishu.content.text] as string[]) {
      if (level === 'full') {
        assert.match(body, /Report model marker/);
        assert.doesNotMatch(body, /https:\/\/example\.test\/path/);
      } else {
        assert.doesNotMatch(body, /Report model marker|Body marker/);
        if (level === 'metadata') assert.match(body, /Report subject marker/);
        else assert.doesNotMatch(body, /Report subject marker/);
      }
    }
  });
}

test('REPORT-03 a channel narrowed after claiming cannot receive an old report', bounded, async (t) => {
  let narrow = () => {};
  const r = await hub(t, { engine: { checkpoint(name, { channelId }) {
    if (name === 'report.before_authorize' && channelId === 'hook') narrow();
  } } });
  const fakes = await channels(t, r, 'full');
  await r.services.accounts.add({ ...r.account, id: 'other', address: 'elsewhere@example.test' }, r.password);
  await r.receive({ subject: 'Sensitive report row' });
  const previous = fakes.webhook.requests.length;
  narrow = () => r.services.channels.update('hook', { accountIds: ['other'] });
  r.services.schedules.add({ ...hourly, accountIds: ['primary'], channelIds: ['hook'], always: true });
  r.services.schedules.run(hourly.id);
  await r.run();
  assert.equal(fakes.webhook.requests.length, previous);
  await r.run();
  assert.equal(fakes.webhook.requests.length, previous);
  assert.deepEqual(r.rows('SELECT state, reason FROM schedule_deliveries'), [{ state: 'suppressed', reason: 'obsolete' }]);
});

test('REPORT-03 a replacement channel with the same id receives nothing from the old run', bounded, async (t) => {
  const { WEBHOOK_URL } = await import('../support/fake-channels.ts');
  let replace = async () => {};
  const r = await hub(t, { engine: { async checkpoint(name) {
    if (name === 'schedule.before_commit') await replace();
  } } });
  const fake = await channels(t, r);
  r.services.schedules.add({ ...hourly, always: true, channelIds: ['native', 'hook'] });
  replace = async () => {
    await r.services.channels.remove('hook');
    await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  };
  r.services.schedules.run(hourly.id);
  await r.run();
  assert.equal(fake.webhook.requests.length, 0);
  assert.deepEqual(r.notifier.delivered.filter(({ kind }) => kind === 'report').map(({ kind }) => kind), ['report']);
  assert.deepEqual(r.rows('SELECT channel FROM schedule_deliveries'), [{ channel: 'native' }]);
});

test('REPORT-01 cross-account sections reach only the model assigned to each account', bounded, async (t) => {
  const { mailboxServer } = await import('./harness.ts');
  const { MockHttpServer } = await import('../support/fakes.ts');
  const { mail } = await import('../support/mail.ts');
  const r = await hub(t);
  const other = await mailboxServer(t);
  const otherAddress = 'another@example.test';
  await r.services.accounts.add({ ...r.account, id: 'another', host: other.server.host, port: other.server.port,
    trustedCertPem: other.cert.cert, address: otherAddress }, r.password);
  await r.run();
  const firstModel = await model(t, r);
  const secondModel = await MockHttpServer.start();
  t.after(() => secondModel.stop());
  await r.services.llm.add({ id: 'second-model', provider: 'openai-compatible', baseUrl: secondModel.url + '/v1', model: 'second', runsLocally: true }, null);
  r.services.llm.assign('another', 'second-model');
  secondModel.reply = () => ({ body: answer() });
  await r.receive({ subject: 'Primary unique subject', text: 'Primary unique body' });
  other.server.inbox.append(mail({ to: otherAddress, subject: 'Secondary unique subject', text: 'Secondary unique body', date: r.clock.now() }), { internalDate: r.clock.now() });
  await r.run();
  const prior = [firstModel.requests.length, secondModel.requests.length];
  firstModel.reply = () => ({ body: answer({ noteworthy: true, text: 'Primary section' }) });
  secondModel.reply = () => ({ body: answer({ noteworthy: true, text: 'Secondary section' }) });
  r.services.schedules.add(hourly);
  const report = await r.services.schedules.preview(hourly.id);
  assert.deepEqual(report.sections.map(({ accountId }) => accountId).sort(), ['another', 'primary']);
  assert.match(report.sections.find(({ accountId }) => accountId === 'another')!.text, /Secondary section/);
  assert.match(report.sections.find(({ accountId }) => accountId === 'primary')!.text, /Primary section/);
  const [first, second] = [firstModel, secondModel].map((http, index) => {
    const requests = http.requests.slice(prior[index]);
    assert.equal(requests.length, 1);
    return question(requests[0]!.body).user;
  });
  assert.match(first!, /Primary unique subject[^]*Primary unique body/);
  assert.doesNotMatch(first!, /Secondary unique/);
  assert.match(second!, /Secondary unique subject[^]*Secondary unique body/);
  assert.doesNotMatch(second!, /Primary unique/);
});
