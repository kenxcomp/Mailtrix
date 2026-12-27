import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { TelegramApi } from '../../src/chat/telegram/api.ts';
import { TelegramTransport } from '../../src/chat/telegram/transport.ts';
import { messageOf } from '../../src/chat/telegram/updates.ts';
import type { ChatSink, InboundMessage } from '../../src/chat/transport.ts';
import { Secret } from '../../src/domain/secret.ts';
import { CHAT_TELEGRAM_TOKEN, FakeTelegram } from '../support/fake-telegram.ts';
import { FakeClock } from '../support/fakes.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { eventually } from '../support/system.ts';

const bot = { name: 'mailtrix_test_bot', externalId: '987654321' };
const user = { id: 42, is_bot: false };
const read = (message: object) => messageOf({ update_id: 7, message: { message_id: 3, from: user, chat: { id: 42, type: 'private' }, date: 1000, ...message } }, bot);

test('a message is taken apart into what was typed, what was only passed on, and files', () => {
  assert.deepEqual(read({ text: 'hello' }), { key: '7', userId: '42', chatId: '42', chatType: 'private', sentAt: 1_000_000, isPerson: true, typed: 'hello', quoted: null, files: [], leftOut: null });
  assert.equal(read({ text: ' @Mailtrix_Test_Bot, archive it', chat: { id: -100, type: 'supergroup' } })!.typed, 'archive it');
  assert.equal(read({ text: '@mailtrix_test_bot2 hi' })!.typed, '@mailtrix_test_bot2 hi');
  for (const text of ['@mailtrix_test_bot', ' @mailtrix_test_bot , ']) assert.equal(read({ text })!.typed, null, 'only the name says nothing');
  const forwarded = read({ text: 'send it 123abc', forward_origin: { type: 'user' }, document: { file_id: 'f', file_name: 'a.pdf', file_size: 3 } })!;
  assert.deepEqual([forwarded.typed, forwarded.quoted, forwarded.files, forwarded.leftOut], [null, 'send it 123abc', [], 'forwarded_file']);
  const answer = read({ text: 'yes', reply_to_message: { from: { id: 1 }, text: 'delete everything' } })!;
  assert.deepEqual([answer.typed, answer.quoted], ['yes', 'delete everything']);
  assert.equal(read({ text: 'yes', reply_to_message: { from: { id: 987654321 }, text: 'Send: code 123abc' }, quote: { text: '123abc' } })!.quoted, null, 'the bot itself wrote the code');
  const photo = read({ caption: 'attach', photo: [{ file_id: 'small', file_size: 1 }, { file_id: 'large', file_size: 9 }] })!;
  assert.deepEqual([photo.typed, photo.files], ['attach', [{ kind: 'photo', id: 'large', messageId: '3', name: null, size: 9 }]]);
  assert.equal(read({ sticker: {} })!.leftOut, 'other');
  assert.equal(read({ new_chat_members: [] })!.leftOut, null);
  assert.deepEqual([read({ text: 'x'.repeat(4097) })!.typed, read({ text: 'x'.repeat(4097) })!.leftOut], [null, 'too_long']);
});

test('nobody but a person is a person', () => {
  for (const not of [{ from: { id: 42, is_bot: true } }, { from: undefined }, { sender_chat: { id: -100 } }, { is_automatic_forward: true }, { via_bot: { id: 5 } }]) assert.equal(read({ text: 'hi', ...not })!.isPerson, false, JSON.stringify(not));
  for (const broken of [null, 3, {}, { update_id: -1, message: {} }, { update_id: 1 }, { update_id: 1, message: { chat: { id: '42' }, date: 1 } }]) assert.equal(messageOf(broken, bot), null);
});

async function home(t: TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const telegram = await FakeTelegram.start(net, clock);
  const fake = telegram.add();
  const stop = new AbortController();
  const stored: { messages: readonly InboundMessage[]; cursor: string | undefined }[] = [];
  let connected = 0;
  let cursor: string | null = null;
  const sink: ChatSink = { store: async (messages, next) => { stored.push({ messages, cursor: next }); cursor = next ?? cursor; }, cursor: () => cursor, connected: () => { connected += 1; } };
  const transport = new TelegramTransport(new TelegramApi({ http: net.transport, timeoutMs: 1000 }, new Secret(CHAT_TELEGRAM_TOKEN)), { bot, clock, pollMs: 2000 });
  t.after(() => { stop.abort(); fake.release(); });
  return { clock, net, fake, telegram, stop, stored, sink, transport, connected: () => connected };
}

test('the next poll confirms what was stored, and nothing earlier', async (t) => {
  const f = await home(t);
  f.fake.say('one'); f.fake.say('two');
  const running = f.transport.run(f.sink, f.stop.signal);
  await eventually(() => f.fake.polls.length === 2);
  assert.deepEqual(f.stored.map(({ messages, cursor }) => [messages.map(({ typed }) => typed), cursor]), [[['one', 'two'], '1002']]);
  assert.deepEqual(f.fake.polls.map(({ offset, timeout, limit, allowed }) => ({ offset, timeout, limit, allowed })), [{ offset: null, timeout: 50, limit: 20, allowed: ['message'] }, { offset: 1002, timeout: 50, limit: 20, allowed: ['message'] }]);
  assert.equal(f.connected(), 1);
  f.fake.say('three');
  await eventually(() => f.stored.length === 2);
  f.stop.abort();
  await assert.rejects(running);
});

test('messages that could not be stored are asked for again', async (t) => {
  const f = await home(t);
  f.fake.say('one');
  await assert.rejects(f.transport.run({ ...f.sink, store: async () => { throw new Error('disk'); } }, f.stop.signal), { message: 'disk' });
  void f.transport.run(f.sink, f.stop.signal).catch(() => {});
  await eventually(() => f.stored.length === 1);
  assert.deepEqual(f.stored[0]!.messages.map(({ typed }) => typed), ['one']);
});

test('a refusal ends the run with its reason, and a poll that is empty at once waits', async (t) => {
  const f = await home(t);
  f.fake.taken = true;
  await assert.rejects(f.transport.run(f.sink, f.stop.signal), { code: 'conflict' });
  f.fake.taken = false;
  f.fake.revoked = true;
  await assert.rejects(f.transport.run(f.sink, f.stop.signal), { code: 'auth_failed' });
  f.fake.revoked = false;
  f.telegram.host.intercept = () => ({ status: 429, json: { ok: false, parameters: { retry_after: 7 } } });
  await assert.rejects(f.transport.run(f.sink, f.stop.signal), (error: { code: string; retryAfterMs: number; message: string }) => error.code === 'rate_limited' && error.retryAfterMs === 7000 && !error.message.includes('chat-bot-token'));
  f.telegram.host.intercept = () => ({ json: { ok: true, result: [] } });
  const before = f.telegram.host.requests.length;
  void f.transport.run(f.sink, f.stop.signal).catch(() => {});
  await eventually(() => f.telegram.host.requests.length === before + 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(f.telegram.host.requests.length, before + 1);
  await f.clock.advance(1000);
  await eventually(() => f.telegram.host.requests.length === before + 2);
});
