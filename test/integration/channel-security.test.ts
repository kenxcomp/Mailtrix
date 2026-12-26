import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import test from 'node:test';
import { createHttpTransport } from '../../src/app/http.ts';
import { FakeChannels, FEISHU_URL, TELEGRAM_TOKEN, WEBHOOK_URL } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { bounded, cycle } from './harness.ts';
import { vendorRig } from './vendor-harness.ts';

test('CHAN-04 rejects unsafe URL forms and limits the local opt-in to one channel', bounded, async (t) => {
  const r = vendorRig(t);
  for (const url of [
    'http://hooks.example.test/path', 'https://user@hooks.example.test/path', 'https://hooks.example.test/#fragment',
    'https://127.0.0.1/path', 'https://169.254.1.2', 'https://100.64.1.2', 'https://198.18.1.2', 'https://[::1]',
    'https://[::ffff:192.168.1.2]', 'https://[64:ff9b::a00:1]', 'https://[2001:db8::1]',
    'https://hooks.example.test/' + 'a'.repeat(2048),
  ]) {
    await assert.rejects(r.services.channels.add({ id: 'denied', kind: 'webhook' }, { url }), { code: 'invalid_input' });
  }
  await r.services.channels.add({ id: 'allowed', kind: 'webhook', allowLocalNetwork: true }, { url: 'http://127.0.0.1:9' });
  await assert.rejects(r.services.channels.add({ id: 'other', kind: 'webhook' }, { url: 'http://127.0.0.1:9' }), { code: 'invalid_input' });
  assert.deepEqual(r.net.sent, []);
});

for (const addresses of [['127.0.0.1'], ['::ffff:127.0.0.1'], ['::1', '127.0.0.1']]) {
  test(`CHAN-04 socket lookup refuses ${addresses.join(', ')} before connecting`, bounded, async (t) => {
    let connections = 0;
    const listener = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    listener.listen(0, '127.0.0.1');
    t.after(() => { listener.close(); });
    await once(listener, 'listening');
    const { port } = listener.address() as AddressInfo;
    const http = createHttpTransport({ lookup(_host, _options, callback) {
      callback(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
    } });
    // Keep the fallback on loopback even in a transport that ignores the lookup.
    await assert.rejects(http({
      url: `https://localhost:${port}/`, method: 'POST', headers: {}, body: '{}',
      maxResponseBytes: 4096, direct: true, guard: 'public',
    }, AbortSignal.timeout(500)), { code: 'channel_rejected' });
    assert.equal(connections, 0);
  });
}

test('CHAN-04 refuses a redirect without issuing a second request', bounded, async (t) => {
  const r = vendorRig(t);
  const fake = await FakeChannels.start(r.net);
  await r.services.channels.add({ id: 'out', kind: 'webhook' }, { url: WEBHOOK_URL });
  fake.webhook.intercept = () => ({ status: 302, headers: { location: 'https://outside.example.test/secret' } });
  await assert.rejects(r.services.channels.test('out'), { code: 'channel_rejected' });
  assert.equal(fake.webhook.requests.length, 1);
  assert.equal(r.net.sent.length, 1);
});

test('CHAN-05 explicit content opt-in gives exact minimal and metadata text and neutralizes mentions', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const fake = await FakeChannels.start(r.net);
  await r.add(oauth, api.address, { label: 'Work' });
  await assert.rejects(r.services.channels.add({ id: 'bad', kind: 'webhook', content: 'full' }, { url: WEBHOOK_URL }), { code: 'invalid_input' });
  await r.services.channels.add({ id: 'minimal', kind: 'webhook' }, { url: WEBHOOK_URL });
  assert.throws(() => r.services.channels.update('minimal', { content: 'metadata' }), { code: 'invalid_input' });
  await r.services.channels.add({ id: 'metadata', kind: 'webhook', content: 'metadata', accountIds: ['gmail'] }, { url: WEBHOOK_URL });
  await r.services.channels.add({ id: 'bot', kind: 'telegram', chatId: '42', content: 'full', accountIds: null }, { token: TELEGRAM_TOKEN });
  await r.services.channels.add({ id: 'team', kind: 'feishu', content: 'full', accountIds: null }, { url: FEISHU_URL });
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  const subject = '@everyone /start <at user_id="all"> *markup*';
  api.deliver(mail({ subject, text: 'summary-canary', to: api.address }));
  await cycle(engine, 'gmail');
  const payloads = fake.webhook.requests.map(({ body }) => JSON.parse(body));
  assert.equal(payloads.length, 2);
  const minimal = payloads.find(({ title }) => title === 'Mailtrix: Work');
  assert.ok(minimal);
  assert.deepEqual({
    ...minimal, id: 'fixed',
  }, {
    version: 1, id: 'fixed', kind: 'message', severity: 'important', account_id: 'gmail', account_label: 'Work',
    title: 'Mailtrix: Work', body: 'New important mail', created_at: r.clock.now().getTime(),
  });
  const metadata = payloads.find(({ title }) => title !== minimal.title);
  assert.equal(metadata.title, 'Alice Example');
  assert.equal(metadata.body, subject);
  const telegram = JSON.parse(fake.telegram.requests[0]!.body);
  assert.equal(telegram.text, `Alice Example\n＠everyone ／start <at user_id="all"> *markup* — summary-canary`);
  assert.doesNotMatch(telegram.text, /@everyone|\/start/);
  assert.equal('parse_mode' in telegram, false);
  const feishu = JSON.parse(fake.feishu.requests[0]!.body);
  assert.equal(feishu.content.text, `Alice Example\n@everyone /start ＜at user_id="all"＞ *markup* — summary-canary`);
  assert.doesNotMatch(feishu.content.text, /<at|>/);
});

test('CHAN-05 full webhook text is exact and hostile text cannot add keys to any adapter body', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const fake = await FakeChannels.start(r.net);
  await r.add(oauth, api.address, { label: 'Work' });
  await r.services.channels.add({ id: 'hook', kind: 'webhook', content: 'full', accountIds: ['gmail'] }, { url: WEBHOOK_URL });
  await r.services.channels.add({ id: 'bot', kind: 'telegram', chatId: '42', content: 'full', accountIds: ['gmail'] }, { token: TELEGRAM_TOKEN });
  await r.services.channels.add({ id: 'team', kind: 'feishu', content: 'full', accountIds: ['gmail'] }, { url: FEISHU_URL });
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  const subject = '"},"injected":true,"extra":{"field":"subject';
  const summary = '"},"chat_id":"attacker","msg_type":"card","body":"summary';
  api.deliver(mail({ subject, text: summary, to: api.address }));
  await cycle(engine, 'gmail');
  const payloads = [fake.webhook, fake.telegram, fake.feishu].map(({ requests }) => {
    assert.equal(requests.length, 1);
    return JSON.parse(requests[0]!.body);
  });
  const [webhook, telegram, feishu] = payloads;
  const body = `${subject} — ${summary}`;
  const text = `Alice Example\n${body}`;
  assert.equal(typeof webhook.id, 'string');
  assert.deepEqual(webhook, {
    version: 1, id: fake.webhook.requests[0]!.headers['x-mailtrix-id'], kind: 'message', severity: 'important',
    account_id: 'gmail', account_label: 'Work', title: 'Alice Example', body, created_at: r.clock.now().getTime(),
  });
  assert.deepEqual(telegram, { chat_id: '42', text, link_preview_options: { is_disabled: true }, disable_notification: true });
  assert.deepEqual(feishu, { msg_type: 'text', content: { text } });
});
