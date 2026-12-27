import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { registerChannelSecret } from '../../src/app/channel-loader.ts';
import type { NewChannel } from '../../src/app/services.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import type { ErrorCode } from '../../src/domain/contracts/enums.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { HttpResponse, HttpTransport } from '../../src/domain/ports.ts';
import type { ChannelConfig, NotificationPayload } from '../../src/domain/types.ts';
import { feishu } from '../../src/notify/channels/feishu.ts';
import { sendOutbound } from '../../src/notify/channels/index.ts';
import { outcomeOf, outcomeOfError } from '../../src/notify/channels/outcome.ts';
import { telegram, telegramText } from '../../src/notify/channels/telegram.ts';
import { parseChannelUrl, parseFeishuUrl } from '../../src/notify/channels/url.ts';
import { webhook } from '../../src/notify/channels/webhook.ts';
import { lastResult } from '../../src/storage/channel-store.ts';
import { NotificationStorage } from '../../src/storage/notification-claim.ts';
import { Writer } from '../../src/storage/writer.ts';
import { FakeChannels, FEISHU_URL, feishuRefused, TELEGRAM_TOKEN, telegramLimited, WEBHOOK_URL } from '../support/fake-channels.ts';
import { FakeClock } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { gmailHome } from './support.ts';

const HOUR = 3_600_000;
const message: NotificationPayload = {
  id: 'message:1:hook', kind: 'message', severity: 'important', title: 'Bob <b>', body: 'Hi @all /start', sound: false, accountId: 'a', accountLabel: 'Work', createdAt: new Date(5),
};
const at = new Date(1_700_000_000_999);
const answer = (status: number, body: unknown = '', headers: Record<string, string> = {}): HttpResponse => ({ status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('what each service gets', () => {
  const hook = webhook.request(message, { url: WEBHOOK_URL, secret: 's' }, {}, at);
  assert.deepEqual(JSON.parse(String(hook.body)), { version: 1, id: message.id, kind: 'message', severity: 'important', account_id: 'a', account_label: 'Work', title: message.title, body: message.body, created_at: 5 });
  assert.equal(hook.headers['x-mailtrix-signature'], `v1=${createHmac('sha256', 's').update(`1700000000.${hook.body}`).digest('hex')}`);
  assert.deepEqual([hook.guard, hook.direct, webhook.request(message, { url: WEBHOOK_URL }, { allowLocalNetwork: true }, at).guard], ['public', true, undefined]);
  assert.deepEqual(JSON.parse(String(telegram.request(message, { token: TELEGRAM_TOKEN }, { chatId: '-1', topicId: 7 }, at).body)), {
    chat_id: '-1', text: 'Bob <b>\nHi ＠all ／start', link_preview_options: { is_disabled: true }, disable_notification: true, message_thread_id: 7,
  });
  const signed = JSON.parse(String(feishu.request(message, { url: FEISHU_URL, secret: 's' }, {}, at).body));
  assert.deepEqual(signed, { msg_type: 'text', content: { text: 'Bob ＜b＞\nHi @all /start' }, timestamp: '1700000000', sign: createHmac('sha256', '1700000000\ns').update('').digest('base64') });
});

test('telegram text cannot name commands, keeps links and has a limit', () => {
  assert.equal(telegramText('/a (/b) x/y https://h.test/p ./c / d'), '／a (／b) x/y https://h.test/p .／c / d');
  assert.equal(telegramText('x'.repeat(5000)).length, 4096);
  assert.equal(telegramText(`${'x'.repeat(4095)}😀`).isWellFormed(), true);
});

test('the outcome of a request', () => {
  const kind = (response: HttpResponse, adapter: Parameters<typeof outcomeOf>[1] = webhook) => { const o = outcomeOf(response, adapter, at); return o.kind === 'retry' ? `retry ${o.retryAfterMs}` : o.kind; };
  assert.deepEqual([204, 302, 400, 500, 429].map((status) => kind(answer(status))), ['sent', 'rejected', 'rejected', 'retry null', 'retry null']);
  assert.equal(kind(answer(429, '', { 'retry-after': '90' })), 'retry 90000');
  assert.equal(kind(answer(429, { ok: false, parameters: { retry_after: 200 } }, { 'retry-after': '90' }), telegram), 'retry 200000');
  assert.deepEqual([{ ok: true }, { ok: false }, 'x', '[]', 'null'].map((body) => kind(answer(200, body), telegram)), ['sent', 'rejected', 'rejected', 'rejected', 'rejected']);
  assert.deepEqual([{ code: 0 }, { code: 9499 }, {}].map((body) => kind(answer(200, body), feishu)), ['sent', 'rejected', 'rejected']);
  const failed = (code: ErrorCode, requestSent: boolean) => outcomeOfError(new MailtrixError(code, code, { requestSent }), null, webhook, at).kind;
  assert.deepEqual([failed('timeout', true), failed('timeout', false), failed('network_error', true), failed('channel_rejected', false)], ['unknown', 'retry', 'retry', 'rejected']);
  const begun = (status: number, adapter: Parameters<typeof outcomeOf>[1] = webhook, code: ErrorCode = 'timeout') =>
    outcomeOfError(new MailtrixError(code, code, { requestSent: true }), { status, headers: { 'retry-after': '90' } }, adapter, at);
  assert.deepEqual(begun(429), { kind: 'retry', code: 'rate_limited', retryAfterMs: 90_000 });
  assert.deepEqual([410, 503].map((status) => begun(status).kind), ['rejected', 'retry']);
  // Any 2xx is success for a webhook. The others name the result in the body, so without one there was no answer.
  assert.deepEqual([begun(200).kind, begun(200, webhook, 'network_error').kind], ['sent', 'sent']);
  for (const adapter of [telegram, feishu]) assert.deepEqual([begun(200, adapter).kind, begun(200, adapter, 'network_error').kind], ['unknown', 'retry']);
});

test('the time to answer starts when the request is written, and a status counts without its body', async () => {
  const send = (http: HttpTransport, signal = new AbortController().signal) => sendOutbound({ http, clock: new FakeClock(at), timeoutMs: 200 }, { settings: {} } as ChannelConfig, { kind: 'webhook', value: { url: WEBHOOK_URL } }, message, signal);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const late = (signal: AbortSignal, requestSent: boolean) => new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new MailtrixError('timeout', 'late', { requestSent })));
  });
  // The connection takes longer than half of the time, and so does the answer.
  assert.deepEqual(await send(async ({ progress }, signal) => {
    const work = async () => { await pause(130); progress!.written(); await pause(130); return answer(204); };
    return Promise.race([work(), late(signal, true)]);
  }), { kind: 'sent' });
  assert.equal((await send((_request, signal) => late(signal, false))).kind, 'retry');
  assert.equal((await send(({ progress }, signal) => { progress!.written(); return late(signal, true); })).kind, 'unknown');
  assert.equal((await send(({ progress }, signal) => { progress!.written(); progress!.answered({ status: 503, headers: {} }); return late(signal, true); })).kind, 'retry');
});

test('the last result is that of the delivery that ended last and never of a removed channel', async (t) => {
  const f = await setup(t);
  await f.hook();
  f.vendors.webhook.intercept = () => ({ status: 503 });
  f.send('one');
  await f.pass();
  // The retry of the first is due before the second arrives, but it runs after it.
  f.db.exec("UPDATE notifications SET not_before = not_before + 60000 WHERE channel = 'hook'");
  await f.clock.advance(60_000);
  f.vendors.webhook.intercept = () => undefined;
  f.send('two');
  await f.pass();
  assert.equal(lastResult(f.db, 'hook')?.state, 'sent');
  f.db.exec("UPDATE notifications SET not_before = 1 WHERE channel = 'hook' AND state = 'pending'");
  f.vendors.webhook.intercept = () => ({ status: 410 });
  await f.pass();
  assert.deepEqual(f.sent().filter((row) => row.startsWith('hook')), ['hook failed channel_rejected 2', 'hook sent - 1']);
  assert.deepEqual({ ...lastResult(f.db, 'hook') }, { state: 'failed', reason: 'channel_rejected' });
  await f.services.channels.remove('hook');
  await f.hook();
  assert.equal(lastResult(f.db, 'hook'), null);
});

test('the token of a Feishu address is known on its own', () => {
  const redactor = createRedactor();
  registerChannelSecret(redactor, 'bot', { url: FEISHU_URL });
  assert.equal(redactor.redact(`hook ${FEISHU_URL.split('/').at(-1)} is unknown`), 'hook [REDACTED] is unknown');
  registerChannelSecret(redactor, 'bot', { url: parseFeishuUrl('https://open.feishu.cn/open-apis/bot/v2/hook/q7Z').href });
  assert.equal(redactor.redact('hook q7Z is unknown'), 'hook [REDACTED] is unknown');
});

test('channel addresses', () => {
  const strict = { allowHttpLoopback: false };
  for (const url of ['x', 'http://h.test/', 'ftp://h.test/', 'https://u@h.test/', 'https://h.test/#', 'https://h.test/#x', `https://h.test/${'x'.repeat(2048)}`]) assert.throws(() => parseChannelUrl(url, strict), { code: 'invalid_input' }, url);
  assert.throws(() => parseChannelUrl('http://127.0.0.1/x', strict), { code: 'invalid_input' });
  for (const url of ['http://127.0.0.1:9/x', 'http://[::1]/']) assert.ok(parseChannelUrl(url, { allowHttpLoopback: true }));
  for (const url of ['http://localhost/', 'http://10.0.0.1/', 'http://127.0.0.1.evil.test/']) assert.throws(() => parseChannelUrl(url, { allowHttpLoopback: true }), { code: 'invalid_input' }, url);
  assert.ok(parseFeishuUrl(FEISHU_URL));
  for (const url of [`${FEISHU_URL}/x`, `${FEISHU_URL}?a=1`, 'https://open.feishu.cn/open-apis/bot/v2/hook/', 'https://open.feishu.cn:444/open-apis/bot/v2/hook/x', 'https://evil.test/open-apis/bot/v2/hook/x']) {
    assert.throws(() => parseFeishuUrl(url), { code: 'invalid_input' }, url);
  }
});

async function setup(t: test.TestContext) {
  const f = await gmailHome(t);
  const vendors = await FakeChannels.start(f.net);
  f.services.rules.add({ name: 'urgent', match: { subject_contains: 'urgent' }, action: { severity: 'urgent' } });
  const engine = await f.engine();
  await engine.runOnce();
  await f.clock.advance(60_000);
  const hook = (more: Partial<NewChannel> = {}) => f.services.channels.add({ id: 'hook', kind: 'webhook', ...more }, { url: WEBHOOK_URL });
  const send = (subject: string) => f.gmail.deliver(mail({ subject, to: f.gmail.address }));
  const pass = () => engine.runOnce({ force: true });
  const sent = () => f.rows("SELECT channel, state, coalesce(reason, '-'), attempts FROM notifications ORDER BY id");
  return { ...f, vendors, engine, start: f.engine, hook, send, pass, sent };
}

test('each channel gets what it wants, and only the text it may have', async (t) => {
  const f = await setup(t);
  await f.hook();
  await f.services.channels.add({ id: 'chat', kind: 'telegram', chatId: '5', minSeverity: 'urgent', content: 'metadata', accountIds: ['a'] }, { token: TELEGRAM_TOKEN });
  await f.services.channels.add({ id: 'bot', kind: 'feishu', content: 'full', accountIds: [] }, { url: FEISHU_URL });
  f.send('plain news');
  f.send('urgent news');
  await f.pass();
  assert.deepEqual(f.sent().sort(), ['chat sent - 1', 'hook sent - 1', 'hook sent - 1', 'native sent - 1', 'native sent - 1']);
  assert.deepEqual(f.vendors.webhook.requests.map(({ body }) => JSON.parse(body).body), ['New important mail', 'New urgent mail']);
  assert.match(JSON.parse(f.vendors.telegram.requests[0]!.body).text, /\nurgent news$/);
  assert.equal(f.vendors.feishu.requests.length, 0);
  assert.deepEqual(f.rows("SELECT count(*), count(DISTINCT json_extract(detail_json, '$.notification')) FROM audit_log WHERE event = 'channel.request'"), ['3 3']);
  assert.deepEqual(f.services.channels.list().map(({ id, settings }) => `${id} ${settings.displayHost ?? '-'}`), ['bot open.feishu.cn', 'chat -', 'hook hooks.example.test', 'native -']);
});

test('waiting times are stored, and the attempts are limited', async (t) => {
  const f = await setup(t);
  await f.services.channels.add({ id: 'chat', kind: 'telegram', chatId: '5' }, { token: TELEGRAM_TOKEN });
  f.vendors.telegram.intercept = () => telegramLimited(45);
  f.send('one');
  await f.pass();
  const due = () => f.db.prepare("SELECT not_before AS at FROM notifications WHERE channel = 'chat'").get()!['at'] as number - f.clock.now().getTime();
  assert.equal(due(), 45_000);
  await f.clock.advance(44_000);
  await f.pass();
  assert.equal(f.vendors.telegram.requests.length, 1);
  f.vendors.telegram.intercept = () => 'drop';
  await f.clock.advance(1_000);
  await f.pass();
  assert.equal(due(), 120_000);
  await f.clock.advance(120_000);
  await f.pass();
  assert.deepEqual(f.sent(), ['chat failed delivery_failed 3', 'native sent - 1']);
});

test('a clock that is set back does not prolong the wait of a delivery', async (t) => {
  const f = await setup(t);
  await f.services.channels.add({ id: 'chat', kind: 'telegram', chatId: '5' }, { token: TELEGRAM_TOKEN });
  const store = new NotificationStorage(f.db, new Writer(f.db, () => {}), () => f.clock.now(), () => false);
  const untilDue = () => store.nextDue('a', 'chat')! - f.clock.now().getTime();
  f.vendors.telegram.intercept = () => telegramLimited(24 * 3600);
  f.send('one');
  await f.pass();
  for (const wait of [0, 24 * HOUR - 1]) {
    await f.clock.advance(wait);
    assert.equal(untilDue(), 24 * HOUR - wait);
    await f.pass();
    assert.equal(f.vendors.telegram.requests.length, 1);
  }
  await f.clock.advance(1);
  await f.pass();
  assert.equal(f.vendors.telegram.requests.length, 2);

  f.vendors.telegram.intercept = () => undefined;
  await f.clock.advance(-3 * 24 * HOUR);
  assert.equal(untilDue() <= 0, true);
  await f.pass();
  assert.deepEqual(f.sent(), ['chat sent - 3', 'native sent - 1']);
});

test('an unavailable keychain costs no attempt, a missing secret and a refusal end it', async (t) => {
  const f = await setup(t);
  await f.services.channels.add({ id: 'bot', kind: 'feishu' }, { url: FEISHU_URL });
  const read = f.credentials.get.bind(f.credentials);
  const parts = f.rows("SELECT ref FROM credential_refs WHERE kind = 'channel'")[0]!;
  f.credentials.get = (ref) => (ref.startsWith(parts) ? Promise.reject(new MailtrixError('credential_unavailable')) : read(ref));
  f.send('one');
  await f.pass();
  assert.deepEqual(f.sent()[0], 'bot pending - 0');
  f.credentials.get = read;
  f.vendors.feishu.intercept = () => feishuRefused();
  await f.clock.advance(60_000);
  await f.pass();
  assert.deepEqual(f.sent()[0], 'bot failed channel_rejected 1');
  await assert.rejects(f.services.channels.test('bot'), { code: 'channel_rejected' });
  for (const name of [...f.credentials.items.keys()]) if (name.startsWith(parts)) f.credentials.items.delete(name);
  f.send('two');
  await f.pass();
  assert.deepEqual(f.sent()[2], 'bot failed credential_missing 1');
});

test('a change between claim and request is respected, and a removal withdraws what waits', async (t) => {
  const f = await setup(t);
  await f.hook({ content: 'minimal' });
  let once = true;
  const engine = await f.start({
    checkpoint: (name, { channelId }) => {
      if (name !== 'notify.before_authorize' || !once) return;
      once = false;
      assert.equal(channelId, 'hook');
      f.services.channels.update('hook', { content: 'metadata', accountIds: null });
    },
  });
  f.send('secret subject');
  await engine.runOnce({ force: true });
  assert.deepEqual(f.vendors.webhook.requests.map(({ body }) => JSON.parse(body).body), ['secret subject']);
  assert.deepEqual(f.sent(), ['hook sent - 1', 'native sent - 1']);

  f.vendors.webhook.intercept = () => ({ status: 503 });
  f.send('two');
  await engine.runOnce({ force: true });
  assert.equal(f.sent()[2], 'hook pending - 1');
  f.services.channels.update('hook', { content: 'minimal' });
  assert.equal(f.sent()[2], 'hook suppressed obsolete 1');
  f.send('three');
  await engine.runOnce({ force: true });
  assert.equal(f.sent()[4], 'hook pending - 1');
  f.services.channels.update('hook', { minSeverity: 'urgent' });
  assert.equal(f.sent()[4], 'hook suppressed obsolete 1');
  await f.services.channels.remove('hook');
  assert.deepEqual(f.rows("SELECT count(*) FROM credential_refs WHERE kind = 'channel'"), ['0']);
  assert.equal([...f.credentials.items.keys()].length, f.rows('SELECT parts FROM credential_refs').map(Number).reduce((a, b) => a + b));
});

test('a hanging channel delays no other, and a channel added later gets its loop', async (t) => {
  const f = await setup(t);
  await f.hook();
  f.vendors.webhook.intercept = () => 'hang';
  await f.engine.stop();
  const engine = await f.start();
  await engine.start();
  await eventually(() => f.gmail.host.count(({ url }) => url.pathname.endsWith('/history')) >= 2);
  f.send('one');
  await f.clock.advance(120_000);
  await eventually(() => f.sent().join() === 'hook sending - 1,native sent - 1');
  await f.services.channels.add({ id: 'chat', kind: 'telegram', chatId: '5' }, { token: TELEGRAM_TOKEN });
  f.send('two');
  await eventually(async () => { await f.clock.advance(5_000); return f.vendors.telegram.requests.length === 1; });
});

test('what cannot be set up', async (t) => {
  const f = await setup(t);
  const { channels } = f.services;
  const add = (more: Partial<NewChannel>, secret: Parameters<typeof channels.add>[1] = { url: WEBHOOK_URL }) => channels.add({ id: 'x', kind: 'webhook', ...more }, secret);
  for (const input of [{ id: 'native' }, { id: 'X' }, { content: 'full' }, { chatId: '1' }, { kind: 'telegram' }, { kind: 'feishu' }, { minSeverity: 'low' }] as Partial<NewChannel>[]) {
    await assert.rejects(add(input), { code: 'invalid_input' }, JSON.stringify(input));
  }
  for (const url of ['https://127.0.0.1/', 'https://10.0.0.1/', 'https://198.18.0.1/', 'https://[::ffff:10.0.0.1]/']) await assert.rejects(add({}, { url }), { code: 'invalid_input' }, url);
  await assert.rejects(add({ accountIds: ['nobody'] }), { code: 'not_found' });
  await add({ allowLocalNetwork: true }, { url: 'http://127.0.0.1:1/' });
  await assert.rejects(add({}), { code: 'conflict' });
  assert.throws(() => channels.update('x', { content: 'metadata' }), { code: 'invalid_input' });
  assert.throws(() => channels.update('x', {}), { code: 'invalid_input' });
  channels.update('native', { content: 'minimal' });
  await assert.rejects(channels.remove('native'), { code: 'invalid_input' });
  await assert.rejects(channels.test('native'), { code: 'invalid_input' });
  await assert.rejects(channels.test('nobody'), { code: 'not_found' });
  assert.equal(f.rows('SELECT count(*) FROM credential_refs')[0], '2');
});
