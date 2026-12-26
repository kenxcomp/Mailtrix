import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { syncOnce } from '../../src/daemon/run.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import { FakeChannels, FEISHU_URL, TELEGRAM_TOKEN, WEBHOOK_URL, feishuRefused, telegramLimited } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { eventually } from '../support/system.ts';

import { bounded, cycle, rig } from './harness.ts';
import { vendorRig } from './vendor-harness.ts';

test('CHAN-01 account, urgency and enabled state route deliveries once across native notifier changes', bounded, async (t) => {
  const r = await rig(t);
  const vendors = vendorRig(t);
  const channels = await FakeChannels.start(vendors.net);
  const { createServices } = await import('../../src/app/services.ts');
  const services = createServices({ ...r, http: vendors.http });
  t.after(() => services.close());
  await services.channels.add({ id: 'hook', kind: 'webhook', minSeverity: 'urgent', accountIds: ['primary'] }, { url: WEBHOOK_URL });
  await services.channels.add({ id: 'other', kind: 'telegram', chatId: '-100', accountIds: [] }, { token: TELEGRAM_TOKEN });
  await services.channels.add({ id: 'off', kind: 'feishu' }, { url: FEISHU_URL });
  services.channels.setEnabled('off', false);
  services.rules.add({ name: 'urgent', match: { subject_contains: 'urgent' }, action: { severity: 'urgent' } });
  const engine = await r.engine({ http: vendors.http });
  await cycle(engine);
  r.append('ordinary important');
  r.append('urgent');
  r.append('for someone else', { to: 'elsewhere@example.test' });
  await cycle(engine);
  assert.equal(r.notifier.delivered.length, 2);
  assert.equal(channels.webhook.requests.length, 1);
  assert.equal(channels.feishu.requests.length + channels.telegram.requests.length, 0);
  assert.deepEqual(r.rows('SELECT channel, count(*) AS n FROM notifications GROUP BY channel ORDER BY channel'), [
    { channel: 'hook', n: 1 }, { channel: 'native', n: 2 },
  ]);
  await engine.stop();
  const replacement = await r.engine({ http: vendors.http, notifier: { id: 'new-setting', deliver: r.notifier.deliver.bind(r.notifier) } });
  await cycle(replacement);
  assert.equal(channels.webhook.requests.length, 1);
  assert.equal(r.notifier.delivered.length, 2);
});

test('CHAN-02 all adapters send the exact wire fields and signatures and check their own success codes', bounded, async (t) => {
  const r = vendorRig(t);
  const fake = await FakeChannels.start(r.net);
  const secret = 'signing-fixture';
  await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL, secret });
  await r.services.channels.add({ id: 'bot', kind: 'telegram', chatId: '-10042', topicId: 9 }, { token: TELEGRAM_TOKEN });
  await r.services.channels.add({ id: 'team', kind: 'feishu' }, { url: FEISHU_URL, secret });
  for (const id of ['hook', 'bot', 'team']) await r.services.channels.test(id);
  const hook = fake.webhook.requests[0]!;
  const web = JSON.parse(hook.body);
  const timestamp = String(r.clock.now().getTime() / 1000);
  assert.equal(hook.method, 'POST');
  assert.equal(hook.url.href, WEBHOOK_URL);
  assert.match(String(hook.headers['content-type']), /^application\/json\b/);
  assert.equal(typeof web.id, 'string');
  assert.equal(typeof web.title, 'string');
  assert.equal(typeof web.body, 'string');
  assert.deepEqual(Object.keys(web).sort(), ['account_id', 'account_label', 'body', 'created_at', 'id', 'kind', 'severity', 'title', 'version']);
  assert.deepEqual([web.kind, web.version, web.account_id, web.account_label, web.created_at], ['system', 1, null, null, r.clock.now().getTime()]);
  assert.equal(hook.headers['x-mailtrix-id'], web.id);
  assert.equal(hook.headers['x-mailtrix-timestamp'], timestamp);
  assert.equal(hook.headers['x-mailtrix-signature'], 'v1=' + createHmac('sha256', secret).update(timestamp + '.' + hook.body).digest('hex'));
  const bot = fake.telegram.requests[0]!;
  const telegram = JSON.parse(bot.body);
  assert.equal(bot.method, 'POST');
  assert.equal(bot.url.pathname, '/bot' + TELEGRAM_TOKEN + '/sendMessage');
  assert.deepEqual(telegram, {
    chat_id: '-10042', text: telegram.text, link_preview_options: { is_disabled: true },
    disable_notification: web.severity !== 'urgent', message_thread_id: 9,
  });
  assert.equal(typeof telegram.text, 'string');
  assert.ok(telegram.text.length > 0 && telegram.text.length <= 4096);
  const team = fake.feishu.requests[0]!;
  const feishu = JSON.parse(team.body);
  assert.equal(team.method, 'POST');
  assert.equal(team.url.href, FEISHU_URL);
  assert.deepEqual(feishu, {
    msg_type: 'text', content: { text: feishu.content.text }, timestamp,
    sign: createHmac('sha256', timestamp + '\n' + secret).update('').digest('base64'),
  });
  assert.equal(typeof feishu.content.text, 'string');
  fake.webhook.intercept = () => ({ status: 400 });
  fake.telegram.intercept = () => ({ json: { ok: false } });
  fake.feishu.intercept = () => feishuRefused();
  for (const id of ['hook', 'bot', 'team']) await assert.rejects(r.services.channels.test(id), { code: 'channel_rejected' });
  assert.deepEqual([fake.webhook.requests.length, fake.telegram.requests.length, fake.feishu.requests.length], [2, 2, 2]);
});

for (const fault of ['seconds', 'date', 'telegram', 'offline', 'timeout', 'refused', 'keychain'] as const) {
  test(`CHAN-03 ${fault} persists its outcome and cannot delay native delivery`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    const fake = await FakeChannels.start(r.net);
    await r.add(oauth, api.address);
    const channel = fault === 'telegram' ? fake.telegram : fake.webhook;
    if (fault === 'telegram') await r.services.channels.add({ id: 'out', kind: 'telegram', chatId: '123' }, { token: TELEGRAM_TOKEN });
    else await r.services.channels.add({ id: 'out', kind: 'webhook' }, { url: WEBHOOK_URL });
    const timing = { channelTimeoutMs: 150 };
    const engine = await r.engine({ timings: timing });
    await cycle(engine, 'gmail');
    await r.clock.advance(1000);
    const at = r.clock.now().getTime();
    if (fault === 'offline') r.net.offline.add(channel.origin);
    if (fault === 'telegram') channel.intercept = () => telegramLimited(90);
    if (fault === 'refused') channel.intercept = () => ({ status: 400 });
    if (fault === 'timeout') channel.intercept = () => 'hang';
    if (fault === 'seconds' || fault === 'date') {
      const retry = fault === 'seconds' ? '90' : new Date(at + 90_000).toUTCString();
      channel.intercept = () => ({ status: 429, headers: { 'retry-after': retry } });
    }
    if (fault === 'keychain') {
      const { get } = r.credentials;
      const ref = r.services.channels.list().find(({ id }) => id === 'out')!.credentialRef!;
      r.credentials.get = async (key) => {
        if (key.startsWith(ref)) throw new MailtrixError('credential_unavailable');
        return get.call(r.credentials, key);
      };
      t.after(() => { r.credentials.get = get; });
    }
    api.deliver(mail({ subject: 'delivery', to: api.address }));
    await cycle(engine, 'gmail');
    assert.equal(r.notifier.delivered.length, 1);
    const row = () => r.rows("SELECT id, state, attempts, not_before, reason FROM notifications WHERE channel='out'")[0]!;
    const first = row();
    if (fault === 'refused' || fault === 'timeout') {
      assert.equal(first.state, fault === 'refused' ? 'failed' : 'sent');
      if (fault === 'refused') assert.equal(first.reason, 'channel_rejected');
      await r.clock.advance(300_000);
      await cycle(engine, 'gmail');
      assert.equal(channel.requests.length, 1);
      return;
    }
    const delay = fault === 'offline' ? 30_000 : fault === 'keychain' ? 60_000 : 90_000;
    assert.equal(first.state, 'pending');
    assert.equal(first.attempts, fault === 'keychain' ? 0 : 1);
    assert.equal(first.not_before, at + delay);
    await engine.stop();
    const count = channel.requests.length;
    channel.intercept = () => undefined;
    r.net.offline.clear();
    if (fault === 'keychain') r.credentials.get = Object.getPrototypeOf(r.credentials).get.bind(r.credentials);
    const reopened = await r.engine({ timings: timing });
    await r.clock.advance(delay - 1);
    await reopened.runOnce();
    assert.equal(channel.requests.length, count);
    await r.clock.advance(1);
    await reopened.runOnce();
    assert.equal(channel.requests.length, count + 1);
    assert.equal(row().state, 'sent');
    assert.equal(row().id, first.id);
    assert.equal(r.notifier.delivered.length, 1);
  });
}

test('CHAN-03 repeated 5xx uses 30 and 120 second retries with a stable delivery id', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const fake = await FakeChannels.start(r.net);
  await r.add(oauth, api.address);
  await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  const at = r.clock.now().getTime();
  api.deliver(mail({ subject: 'retry', to: api.address }));
  fake.webhook.intercept = () => ({ status: 503 });
  await cycle(engine, 'gmail');
  for (const delay of [30_000, 120_000]) {
    const count = fake.webhook.requests.length;
    await r.clock.advance(delay - 1);
    await engine.runOnce();
    assert.equal(fake.webhook.requests.length, count);
    await r.clock.advance(1);
    await engine.runOnce();
    assert.equal(fake.webhook.requests.length, count + 1);
  }
  await r.clock.advance(300_000);
  await engine.runOnce();
  assert.deepEqual(fake.webhook.requests.map((request) => request.at - at), [0, 30_000, 150_000]);
  assert.equal(new Set(fake.webhook.requests.map(({ headers }) => headers['x-mailtrix-id'])).size, 1);
  assert.deepEqual(r.rows("SELECT state, reason, attempts FROM notifications WHERE channel='hook'"), [
    { state: 'failed', reason: 'delivery_failed', attempts: 3 },
  ]);
  assert.equal(r.notifier.delivered.length, 1);
});

test('CHAN-05 storm and account notices are routed and deduplicated separately for each channel', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const fake = await FakeChannels.start(r.net);
  await r.add(oauth, api.address, { label: 'Work' });
  await r.services.channels.add({ id: 'important', kind: 'webhook' }, { url: WEBHOOK_URL });
  await r.services.channels.add({ id: 'urgent', kind: 'telegram', chatId: '42', minSeverity: 'urgent' }, { token: TELEGRAM_TOKEN });
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  for (let i = 0; i < 12; i += 1) api.deliver(mail({ subject: `mail ${i}`, to: api.address }));
  await cycle(engine, 'gmail');
  assert.equal(r.notifier.delivered.length, 10);
  assert.equal(fake.webhook.requests.length, 10);
  assert.equal(fake.telegram.requests.length, 0);
  await r.clock.advance(599_000);
  await engine.runOnce();
  assert.deepEqual(r.rows("SELECT channel, state, suppressed_count FROM notifications WHERE kind='storm' ORDER BY channel"), [
    { channel: 'important', state: 'sent', suppressed_count: 2 }, { channel: 'native', state: 'sent', suppressed_count: 2 },
  ]);
  const storm = JSON.parse(fake.webhook.requests.at(-1)!.body);
  assert.deepEqual([storm.kind, storm.title, storm.body], ['storm', 'Mailtrix: Work', '2 more messages arrived without a notification.']);
  oauth.revoke(api.address, { access: true });
  await engine.runOnce({ force: true });
  await engine.runOnce({ force: true });
  assert.deepEqual(r.rows("SELECT channel, state FROM notifications WHERE kind='system' ORDER BY channel"), [
    { channel: 'important', state: 'sent' }, { channel: 'native', state: 'sent' }, { channel: 'urgent', state: 'sent' },
  ]);
  assert.equal(fake.webhook.requests.length, 12);
  assert.equal(fake.telegram.requests.length, 1);
});

test('CHAN-03 sync once delivers native mail while the same message webhook is still waiting for its response', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const fake = await FakeChannels.start(r.net);
  await r.add(oauth, api.address);
  await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  await syncOnce(r);
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'alongside webhook', to: api.address }));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.webhook.intercept = async () => {
    started.resolve();
    await release.promise;
    return { status: 204 };
  };
  const run = syncOnce(r);
  void run.catch(() => {});
  try {
    await Promise.race([started.promise, run.then(() => assert.fail('webhook was never attempted'))]);
    await eventually(() => r.notifier.delivered.length === 1);
    assert.deepEqual(r.rows("SELECT state FROM notifications WHERE channel='hook'"), [{ state: 'sending' }]);
  } finally {
    release.resolve();
    await run;
  }
  assert.deepEqual(r.rows("SELECT state FROM notifications WHERE channel='hook'"), [{ state: 'sent' }]);
  assert.equal(fake.webhook.requests.length, 1);
  assert.equal(r.notifier.delivered.length, 1);
});
