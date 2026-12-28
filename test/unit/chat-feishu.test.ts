import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { FeishuApi } from '../../src/chat/feishu/api.ts';
import { askEndpoint, pingOf } from '../../src/chat/feishu/endpoint.ts';
import { messageOfEvent } from '../../src/chat/feishu/events.ts';
import { EventParts } from '../../src/chat/feishu/parts.ts';
import { FeishuTransport } from '../../src/chat/feishu/transport.ts';
import { BotChanged } from '../../src/chat/inbound.ts';
import type { ChatSink, InboundMessage } from '../../src/chat/transport.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { Secret } from '../../src/domain/secret.ts';
import { FakeFeishu, FEISHU_APP } from '../support/fake-feishu.ts';
import { FakeClock } from '../support/fakes.ts';
import { eventually } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';

const about = { appId: FEISHU_APP.app_id, botId: 'ou_bot0000000001' };

async function home(t: TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const feishu = await FakeFeishu.start(net, clock);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const secrets: { secret: Secret; what: string }[] = [];
  const stored: InboundMessage[] = [];
  const dropped: number[] = [];
  const state = { connected: 0, store: async (messages: readonly InboundMessage[]): Promise<void> => { stored.push(...messages); } };
  const sink: ChatSink = { store: (messages) => state.store(messages), cursor: () => null, connected: () => { state.connected += 1; } };
  const deps = { http: net.transport, timeoutMs: 1000, clock, app: FEISHU_APP, origin: 'https://open.feishu.cn', register: (secret: Secret, what: 'access' | 'socket') => { secrets.push({ secret, what }); } };
  const transport = new FeishuTransport(new FeishuApi(deps), { ...deps, host: 'feishu.cn', sockets: feishu.sockets, bot: { name: 'Mail bot', externalId: about.botId }, answerMs: 100, onDropped: (count) => dropped.push(count) });
  const start = async () => { const running = transport.run(sink, stop.signal); running.catch(() => {}); await eventually(() => state.connected > 0); return { running }; };
  const answered = (id: string) => eventually(() => feishu.acks(id).at(-1));
  return { clock, net, feishu, stop, secrets, stored, dropped, state, deps, transport, start, answered };
}

test('events become messages with only what the user typed', async (t) => {
  const { feishu } = await home(t);
  const read = (options: Parameters<FakeFeishu['event']>[0]) => messageOfEvent(feishu.event(options).body, about) as InboundMessage;
  const plain = read({ text: 'hello' });
  assert.deepEqual([plain.typed, plain.userId, plain.chatId, plain.chatType, plain.isPerson, plain.leftOut], ['hello', 'ou_user0000000001', 'oc_private0001', 'private', true, null]);
  const mentions = [{ key: '@_user_1', id: { open_id: about.botId }, name: 'Mail bot' }, { key: '@_user_2', id: { open_id: 'ou_2' }, name: 'Ann' }];
  const group = read({ text: '@_user_1 ask @_user_2', group: true, message: { mentions } });
  assert.deepEqual([group.typed, group.chatType], ['ask @Ann', 'group']);
  const post = read({ type: 'post', content: { title: 'T', content: [[{ tag: 'text', text: 'see ' }, { tag: 'a', text: 'this', href: 'https://x.test' }], [{ tag: 'img', image_key: 'img_1' }]] } });
  assert.deepEqual([post.typed, post.files.map(({ id }) => id)], ['T\nsee this https://x.test', ['img_1']]);
  assert.deepEqual(read({ type: 'file', content: { file_key: 'file_1', file_name: 'a.pdf' }, message: { message_id: 'om_1' } }).files, [{ kind: 'document', id: 'file_1', messageId: 'om_1', name: 'a.pdf', size: null }]);
  assert.equal(read({ type: 'merge_forward', content: 'Merged and Forwarded Message' }).leftOut, 'other');
  assert.equal(read({ text: 'x'.repeat(200_000) }).leftOut, 'too_long');
  assert.equal(read({ text: 'hi', senderType: 'app' }).isPerson, false);
  assert.equal(messageOfEvent(feishu.event({ text: 'hi', appId: 'cli_other' }).body, about), 'ignored');
  assert.equal(messageOfEvent({ header: { app_id: about.appId, event_type: 'im.chat.updated_v1' } }, about), 'ignored');
  for (const broken of [null, 'x', {}, { header: { app_id: about.appId, event_type: 'im.message.receive_v1' }, event: { message: { message_id: '../x' }, sender: {} } }]) assert.equal(messageOfEvent(broken, about), null);
});

test('parts of an event are put together in any order, within limits and in time', () => {
  const parts = new EventParts();
  const part = (id: string, index: number, count = 3, bytes = Buffer.from(String(index))) => ({ id, count, index, bytes });
  assert.equal(parts.add(part('a', 2), 0), null);
  assert.equal(parts.add(part('a', 0), 0), null);
  assert.equal(parts.add(part('a', 0), 0), null, 'the same part again');
  assert.equal(Buffer.from(parts.add(part('a', 1), 1000) as Uint8Array).toString(), '012');
  assert.equal(parts.add(part('b', 0, 2), 0), null);
  assert.equal(parts.add(part('b', 1, 2), 31_000), null, 'the first part is too old');
  for (const [index, count] of [[3, 3], [-1, 3], [0, 0], [0, 17], [NaN, 2], [0, 1.5]] as const) assert.equal(parts.add(part('c', index, count), 0), 'invalid');
  assert.equal(parts.add(part('d', 0, 2), 40_000), null);
  assert.equal(parts.add(part('d', 1, 3), 40_000), 'invalid', 'another number of parts');
  assert.equal(parts.add(part('e', 0, 2, Buffer.alloc(3 * 1024 * 1024)), 40_000), null);
  assert.equal(parts.add(part('e', 1, 2, Buffer.alloc(3 * 1024 * 1024)), 40_000), 'invalid');
});

test('the address of the connection is checked, kept secret and asked for with the app', async (t) => {
  const { feishu, deps, secrets } = await home(t);
  const ask = () => askEndpoint({ ...deps, host: 'feishu.cn' }, new AbortController().signal);
  const { url, service, pingMs } = await ask();
  assert.deepEqual([service, pingMs, secrets.at(-1)], [33554678, 120_000, { secret: url, what: 'socket' }]);
  assert.ok(!String(url).includes('ticket'));
  for (const address of ['ws://msg-frontier.feishu.cn/?service_id=1', 'wss://feishu.cn.evil.test/?service_id=1', 'wss://msg-frontier.larksuite.com/?service_id=1', 'wss://u:p@msg-frontier.feishu.cn/?service_id=1', 'wss://msg-frontier.feishu.cn/', 'nothing']) {
    feishu.socketAddress = () => address;
    await assert.rejects(ask(), (error: { code: string; message: string }) => error.code === 'protocol_error' && !error.message.includes('wss:'), address);
  }
  for (const [code, expected] of [[514, 'auth_failed'], [403, 'auth_failed'], [1000040350, 'conflict'], [1, 'network_error']] as const) {
    feishu.endpoint.code = code;
    await assert.rejects(ask(), { code: expected });
  }
  assert.deepEqual([1, 60, 10_000, '5', undefined].map((PingInterval) => pingOf({ PingInterval })), [10_000, 60_000, 300_000, null, null]);
});

test('an event is answered with 200 only after its message is stored', async (t) => {
  const f = await home(t);
  await f.start();
  let release = (): void => {};
  f.state.store = async (messages) => { await new Promise<void>((resolve) => { release = resolve; }); f.stored.push(...messages); };
  const event = f.feishu.event({ text: 'hello' });
  const id = f.feishu.push(event, { parts: 3 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(f.feishu.acks(id), []);
  release();
  const ack = await f.answered(id);
  assert.equal(ack.code, 200);
  assert.ok('biz_rt' in ack.headers && ack.headers['trace_id'] === 'trace' && ack.headers['seq'] === '2');
  assert.deepEqual(f.stored.map(({ typed }) => typed), ['hello']);
  const slow = f.feishu.push(f.feishu.event({ text: 'slow' }));
  assert.equal((await f.answered(slow)).code, 500, 'not stored in time');
  release();
  f.state.store = async () => { throw new MailtrixError('conflict', 'busy'); };
  assert.equal((await f.answered(f.feishu.say('later'))).code, 500);
});

test('what is no message for this bot is answered or dropped, and none of it is stored', async (t) => {
  const f = await home(t);
  const { running } = await f.start();
  assert.equal((await f.answered(f.feishu.push({ body: { any: 1 } }, { type: 'card' }))).code, 200);
  assert.equal((await f.answered(f.feishu.say('hi', { appId: 'cli_other' }))).code, 200);
  f.feishu.link.push(Buffer.from('garbage'));
  const broken = f.feishu.push({ body: 'no json' as unknown as Record<string, unknown> });
  const [first] = f.feishu.frames({ a: 'x'.repeat(100) }, { parts: 2, id: 'half' }).frames;
  f.feishu.link.push(first!);
  await f.answered(f.feishu.say('last'));
  assert.deepEqual([f.feishu.acks(broken), f.feishu.acks('half'), f.stored.map(({ typed }) => typed)], [[], [], ['last']]);
  f.feishu.link.close();
  await running;
  assert.deepEqual(f.dropped, [2]);
});

test('a change of the bot and a crash end the connection, and only the change is answered', async (t) => {
  const f = await home(t);
  const { running } = await f.start();
  f.state.store = async () => { throw new BotChanged(); };
  const id = f.feishu.say('one');
  await assert.rejects(running, BotChanged);
  assert.equal((await f.answered(id)).code, 500);
  f.state.connected = 0;
  f.state.store = async () => { throw new Error('crash'); };
  const again = await f.start();
  const second = f.feishu.say('two');
  await assert.rejects(again.running, { message: 'crash' });
  assert.deepEqual([f.feishu.acks(second), f.feishu.links.every(({ closed }) => closed)], [[], true]);
});

test('pings follow the server, and a connection without a word is closed', async (t) => {
  const f = await home(t);
  const { running } = await f.start();
  const { link } = f.feishu;
  link.nextConfig = { PingInterval: 30 };
  await f.clock.advance(120_000);
  await eventually(() => link.frames.length === 1);
  assert.deepEqual([link.frames[0]!.headers, link.frames[0]!.service, link.frames[0]!.method], [{ type: 'ping' }, 33554678, 0]);
  await f.clock.advance(120_000);
  await f.clock.advance(30_000);
  assert.ok(link.frames.length >= 3);
  link.answersPings = false;
  await f.clock.advance(90_000);
  await running;
  assert.equal(link.closed, true);
});

test('a refused handshake and the end of the program leave nothing open', async (t) => {
  const f = await home(t);
  f.feishu.refuseSocket = true;
  await assert.rejects(f.transport.run({ store: async () => {}, cursor: () => null, connected: () => {} }, f.stop.signal), { code: 'network_error' });
  f.feishu.refuseSocket = false;
  const { running } = await f.start();
  f.stop.abort();
  await running;
  assert.equal(f.feishu.links.at(-1)!.closed, true);
});
