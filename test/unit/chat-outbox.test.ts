import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { recoverBot } from '../../src/app/chat-recovery.ts';
import { deliverLines } from '../../src/chat/outbox.ts';
import { Slots } from '../../src/chat/slots.ts';
import { createSpeaker } from '../../src/chat/speaker.ts';
import { plainMessage, type SendOutcome } from '../../src/chat/transport.ts';
import { disableBot, enableBot } from '../../src/storage/chat-bots.ts';
import { nextLineAt, queueLine } from '../../src/storage/chat-outbox.ts';
import { FakeClock } from '../support/fakes.ts';
import { chatContext, seedBot, seedConversation } from './chat-support.ts';
import { DAY, hubHome } from './hub-support.ts';

function setup(t: TestContext) {
  const f = hubHome(t);
  seedBot(f.db);
  const conversation = seedConversation(f.db);
  const chat = chatContext(f);
  const line = (text: string) => queueLine(f.db, conversation, text, f.now());
  return { ...f, ...chat, conversation, line, states: () => f.rows('SELECT state, attempts FROM chat_outbox ORDER BY id') };
}

test('lines go out in order, each under a name that stays the same', async (t) => {
  const f = setup(t);
  f.line('one'); f.line('two');
  await deliverLines(f.context);
  assert.deepEqual(f.said.map(({ text }) => text), ['one', 'two']);
  assert.deepEqual(f.states(), ['sent 1', 'sent 1']);
  assert.ok(f.said.every(({ id }) => id.length <= 50) && f.said[0]!.id !== f.said[1]!.id);
});

test('a line is tried five times at most, a refused one once, and an old one not at all', async (t) => {
  const f = setup(t);
  const outcomes: SendOutcome[] = [{ kind: 'unknown', code: 'timeout' }, { kind: 'retry', code: 'rate_limited', retryAfterMs: 90_000 }];
  let tries = 0;
  f.state.answer = async () => { tries += 1; return outcomes.shift() ?? { kind: 'unknown', code: 'timeout' }; };
  f.line('report');
  await deliverLines(f.context);
  assert.equal(nextLineAt(f.db, 'bot')! - f.now(), 5_000);
  // Nothing before its time.
  await deliverLines(f.context);
  assert.equal(tries, 1);
  await f.clock.advance(5_000);
  await deliverLines(f.context);
  assert.equal(nextLineAt(f.db, 'bot')! - f.now(), 90_000);
  for (let more = 0; more < 10; more += 1) { await f.clock.advance(90_000); await deliverLines(f.context); }
  assert.equal(tries, 5);
  assert.deepEqual(f.states(), ['failed 5']);
  f.state.answer = async () => { tries += 1; return { kind: 'rejected', code: 'channel_rejected' }; };
  f.line('refused');
  await deliverLines(f.context);
  assert.deepEqual([tries, f.states()[1]], [6, 'failed 1']);
  f.line('old');
  f.clock.jump(DAY + 1);
  await deliverLines(f.context);
  assert.equal(tries, 6);
});

test('somebody who was taken off the list hears nothing more', async (t) => {
  const f = setup(t);
  f.line('report');
  f.db.exec("DELETE FROM chat_allowed WHERE kind = 'user'");
  await deliverLines(f.context);
  assert.deepEqual([f.said.length, f.states()], [0, ['failed 1']]);
});

test('a line, or the rest of one, that waited for its turn is not sent to somebody who was taken off meanwhile', async (t) => {
  for (const [text, before] of [['report', 1], ['long '.repeat(1_000), 0]] as const) {
    const f = setup(t);
    const sent: string[] = [];
    f.context.speaker = createSpeaker({ kind: 'telegram', clock: f.clock, audit: async () => {}, send: async (_chat, _message, id, _signal, isWanted) => { if (!isWanted()) return { kind: 'unwanted' }; sent.push(id); return { kind: 'sent' }; } });
    if (before === 1) await f.context.speaker.say({ id: '7001', type: 'private' }, plainMessage('x'), 'earlier', f.context.stop, () => true);
    f.line(text);
    const delivered = deliverLines(f.context);
    await f.clock.advance(0);
    assert.deepEqual([sent.length, f.states()], [1, ['sending 1']]);
    f.db.exec("DELETE FROM chat_allowed WHERE kind = 'user'");
    await f.clock.advance(5_000);
    await delivered;
    assert.deepEqual([sent.length, f.states()], [1, ['failed 1']]);
  }
});

test('a bot that is switched off is silent, and says what waits when it is on again', async (t) => {
  for (const silence of [(f: ReturnType<typeof setup>) => { disableBot(f.db, 'bot'); }, (f: ReturnType<typeof setup>) => { enableBot(f.db, 'bot', true, f.now()); }]) {
    const f = setup(t);
    const sent: string[] = [];
    f.context.speaker = createSpeaker({ kind: 'telegram', clock: f.clock, audit: async () => {}, send: async (_chat, _message, id, _signal, isWanted) => { if (!isWanted()) return { kind: 'unwanted' }; sent.push(id); return { kind: 'sent' }; } });
    await f.context.speaker.say({ id: '7001', type: 'private' }, plainMessage('x'), 'earlier', f.context.stop, () => true);
    f.line('report');
    // It waits for its turn in the chat.
    const delivered = deliverLines(f.context);
    await f.clock.advance(0);
    silence(f);
    await f.clock.advance(5_000);
    await delivered;
    assert.deepEqual([sent, f.states()], [['earlier'], ['pending 0']]);
    f.clock.jump(60_000);
    await deliverLines(f.context);
    assert.deepEqual([sent.length, f.states()], [1, ['pending 0']]);
    enableBot(f.db, 'bot', false, f.now());
    await deliverLines(f.context);
    assert.deepEqual([sent.length, f.states()], [2, ['sent 1']]);
  }
});

test('what a dead worker of one bot has left is given back, not that of another', (t) => {
  const f = setup(t);
  seedBot(f.db, { id: 'other' });
  const other = seedConversation(f.db, { bot: 'other' });
  for (const conversation of [f.conversation, other]) {
    queueLine(f.db, conversation, 'x', 0);
    for (const attempts of [1, 2]) f.db.prepare("INSERT INTO chat_inbox (bot_id, external_key, conversation_id, sent_at, received_at, payload_json, state, attempts) SELECT bot_id, ?, id, 0, 0, '{}', 'running', ? FROM chat_conversations WHERE id = ?").run(`r${attempts}`, attempts, conversation);
  }
  f.db.exec("UPDATE chat_outbox SET state = 'sending'");
  recoverBot(f.db, 'bot', 0);
  assert.deepEqual(f.rows('SELECT bot_id, state FROM chat_inbox ORDER BY id'), ['bot waiting', 'bot done', 'other running', 'other running']);
  assert.deepEqual(f.rows('SELECT conversation_id, state FROM chat_outbox ORDER BY id'), [`${f.conversation} pending`, `${other} sending`, `${f.conversation} pending`]);
});

test('one message a second to a chat, twenty a minute to a Telegram group, and chats do not wait for each other', async () => {
  const clock = new FakeClock();
  const start = clock.now().getTime();
  const sent: string[] = [];
  const speaker = createSpeaker({ kind: 'telegram', clock, audit: async () => {}, send: async (chat) => { sent.push(`${chat} ${(clock.now().getTime() - start) / 1000}`); return { kind: 'sent' }; } });
  const signal = new AbortController().signal;
  const say = (id: string, type: 'private' | 'group') => speaker.say({ id, type }, plainMessage('x'), 'id', signal, () => true);
  const all = Promise.all([say('1', 'private'), say('1', 'private'), say('2', 'private'), ...Array.from({ length: 21 }, () => say('-3', 'group'))]);
  await clock.advance(0);
  assert.deepEqual(sent.toSorted(), ['-3 0', '1 0', '2 0']);
  await clock.advance(59_000);
  assert.ok(sent.includes('1 1'));
  assert.equal(sent.filter((one) => one.startsWith('-3')).length, 20);
  await clock.advance(1_000);
  await all;
  assert.equal(sent.at(-1), '-3 60');
  // One that was given up does not hold back the next one.
  const over = new AbortController();
  const waiting = speaker.say({ id: '-3', type: 'group' }, plainMessage('x'), 'id', over.signal, () => true);
  over.abort();
  await assert.rejects(waiting);
});

test('places are given out in turn, and one who leaves takes none', async () => {
  const slots = new Slots(1);
  const { signal } = new AbortController();
  const first = await slots.take(signal);
  const over = new AbortController();
  const left = slots.take(over.signal);
  const next = slots.take(signal);
  over.abort();
  await assert.rejects(left);
  first(); first();
  const release = await next;
  release();
  (await slots.take(signal))();
});
