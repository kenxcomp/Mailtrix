import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { BotChanged } from '../../src/chat/inbound.ts';
import type { ChatFile } from '../../src/chat/transport.ts';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import { disableBot, enableBot, removeAllowed, setBotContent } from '../../src/storage/chat-bots.ts';
import { eventually } from '../support/system.ts';
import { seedBot, seedConfirmation, seedConversation, workers } from './chat-support.ts';
import { DAY, hubHome } from './hub-support.ts';

const LISTS = ['user', 'chat'] as const;
const FILE: ChatFile = { kind: 'document', id: 'f1', messageId: 'x', name: 'a.txt', size: 5 };

/** A bot whose model waits until it is told what to answer. */
function setup(t: TestContext) {
  const f = hubHome(t);
  seedBot(f.db, { users: ['7001', '7002'], chats: ['7001', '7002'] });
  const conversation = seedConversation(f.db);
  f.mail({ subject: 'Hello', body: 'BODYTEXT' });
  f.db.prepare(`UPDATE chat_conversations SET handles_json = '{"next":2,"messages":{"m1":1}}'`).run();
  const asked: string[] = [];
  const waiting: ((step: object) => void)[] = [];
  const bot = workers(f, { conversation, model: ({ user }) => { asked.push(user); return new Promise((resolve) => { waiting.push((step) => { resolve(JSON.stringify(step)); }); }); } });
  const answer = async (step: object) => { (await eventually(() => waiting.shift(), 5_000, 'a question'))(step); };
  return { ...f, ...bot, conversation, asked, answer, isAsked: (count: number) => eventually(() => asked.length === count, 5_000, `question ${count}`), revoke: (kind: 'user' | 'chat') => { removeAllowed(f.db, 'bot', kind, '7001'); } };
}

test('who is taken off the lists during a turn gets no answer, and what waits behind it has no effect', async (t) => {
  for (const kind of LISTS) for (const step of [{ step: 'show_mail', mail: 'm1' }, { step: 'reply', text: 'It says BODYTEXT.' }, { step: 'draft_reply', mail: 'm1', intent: 'yes' }, { step: 'edit_instructions' }]) {
    const f = setup(t);
    f.put('read it');
    f.put('/show m1');
    f.put('and this file', [FILE]);
    const first = f.start();
    await f.isAsked(1);
    f.revoke(kind);
    await f.answer(step);
    await first.end();
    assert.ok(first.failures[0] instanceof BotChanged, `${kind} ${step.step}`);
    const second = f.start();
    await second.end();
    assert.deepEqual([f.asked.length, f.said, f.loaded, second.failures], [1, [], [], []]);
    assert.deepEqual(f.inbox(), ['done', 'done', 'done']);
    assert.equal(f.rows('SELECT count(*) FROM drafts').join(), '0');
    assert.deepEqual(f.rows("SELECT text FROM chat_entries WHERE text LIKE '%file%' OR text LIKE '%/show%'"), []);
  }
});

test('a message that waits is refused by the next worker without an entry, a question or a download', async (t) => {
  for (const kind of LISTS) {
    const f = setup(t);
    for (const text of ['hello', '/show m1']) f.put(text);
    f.put(null, [FILE]);
    f.revoke(kind);
    const worker = f.start();
    await worker.end();
    assert.deepEqual([f.asked, f.said, f.loaded, f.rows('SELECT text FROM chat_entries'), f.rows('SELECT text FROM chat_outbox')], [[], [], [], [], []]);
    assert.deepEqual(f.inbox(), ['done', 'done', 'done']);
  }
});

test('a worker with old settings leaves a message as it is', async (t) => {
  const f = setup(t);
  f.put('/show m1');
  const old = f.start();
  // It takes the message only after this.
  setBotContent(f.db, 'bot', 'metadata');
  setBotContent(f.db, 'bot', 'full');
  await old.end();
  assert.ok(old.failures[0] instanceof BotChanged);
  assert.deepEqual(f.rows('SELECT state, attempts FROM chat_inbox'), ['waiting 0']);
  await f.start().end();
  assert.match(f.said.join('\n'), /BODYTEXT/);
});

test('files are not loaded or kept for somebody who was just taken off', async (t) => {
  const f = setup(t);
  f.put(null, [FILE, { ...FILE, id: 'f2' }]);
  const first = f.start();
  for (const id of ['f1', 'f2']) first.state.files.set(id, Buffer.from('bytes'));
  f.during.load = () => { f.revoke('user'); };
  await first.end();
  await f.start().end();
  assert.ok(first.failures[0] instanceof BotChanged);
  assert.deepEqual([f.loaded, f.said, f.rows('SELECT id FROM chat_files'), f.inbox()], [['f1'], [], [], ['done']]);
});

test('a turn that a disabled bot left behind is not answered days later', async (t) => {
  const f = setup(t);
  f.put('read it');
  const first = f.start();
  await f.isAsked(1);
  disableBot(f.db, 'bot');
  await f.answer({ step: 'reply', text: 'It says BODYTEXT.' });
  await first.end();
  f.clock.jump(2 * DAY);
  enableBot(f.db, 'bot', false, f.now());
  await f.start().end();
  assert.deepEqual([f.asked.length, f.said, f.inbox()], [1, [CHAT_TEXT.oldMessages(1)], ['done']]);
});

test('an answer made at the level full is not sent after a downgrade, also not after a pause', async (t) => {
  const f = setup(t);
  f.put('read it');
  const first = f.start();
  await f.answer({ step: 'show_mail', mail: 'm1' });
  await f.isAsked(2);
  setBotContent(f.db, 'bot', 'metadata');
  await f.answer({ step: 'reply', text: 'It says BODYTEXT.' });
  await first.end();
  assert.deepEqual([f.said, f.inbox()], [[], ['running']]);
  // The next worker deals with it again, at the level of now.
  const again = f.start();
  await f.answer({ step: 'show_mail', mail: 'm1' });
  await f.isAsked(4);
  assert.doesNotMatch(f.asked.slice(2).join('\n'), /BODYTEXT/);
  await f.answer({ step: 'reply', text: 'I cannot see the text.' });
  await again.end();
  assert.deepEqual(f.said.splice(0), ['I cannot see the text.']);
  // The answer is stored already, and the service asks to send it later.
  setBotContent(f.db, 'bot', 'full');
  f.put('read it once more');
  const late = f.start();
  late.state.answer = async () => { setBotContent(f.db, 'bot', 'metadata'); return { kind: 'retry', code: 'rate_limited', retryAfterMs: 10 }; };
  await f.answer({ step: 'reply', text: 'It says BODYTEXT.' });
  await late.end();
  await f.start().end();
  assert.deepEqual([f.said, f.inbox()], [[], ['done', 'done']]);
  setBotContent(f.db, 'bot', 'full');
  f.put('/show m1');
  const second = f.start();
  second.state.answer = async () => { setBotContent(f.db, 'bot', 'metadata'); return { kind: 'retry', code: 'rate_limited', retryAfterMs: 10 }; };
  await second.end();
  assert.ok(second.failures[0] instanceof BotChanged);
  assert.deepEqual(f.said, []);
  // The command was not dealt with yet, so it is answered at the level of now.
  await f.start().end();
  assert.match(f.said.join('\n'), /Hello[\s\S]*does not show the text/);
  assert.doesNotMatch(f.said.join('\n'), /BODYTEXT/);
});

test('after a crash within the hour a message of a listed user is still answered', async (t) => {
  const f = setup(t);
  f.put('read it');
  f.db.prepare("UPDATE chat_inbox SET state = 'running', attempts = 1").run();
  const worker = f.start();
  await f.answer({ step: 'reply', text: 'Here I am.' });
  await worker.end();
  assert.deepEqual([f.said, f.inbox()], [['Here I am.'], ['done']]);
});

test('/cancel of somebody who was taken off ends nothing and gets no answer', async (t) => {
  for (const kind of LISTS) {
    const f = setup(t);
    seedConfirmation(f.db, { conversation: f.conversation, now: f.now(), kind: 'category' });
    f.put('/cancel');
    f.revoke(kind);
    await f.start().end();
    assert.deepEqual([f.said, f.inbox(), f.rows('SELECT state FROM chat_confirmations')], [[], ['done'], ['waiting']]);
  }
  const f = setup(t);
  seedConfirmation(f.db, { conversation: f.conversation, now: f.now(), kind: 'category' });
  f.put('/cancel');
  await f.start().end();
  assert.deepEqual([f.said, f.rows('SELECT state, reason FROM chat_confirmations')], [[CHAT_TEXT.ended.rejected], ['ended rejected']]);
});
