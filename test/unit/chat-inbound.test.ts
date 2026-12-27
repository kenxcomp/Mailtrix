import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { admit, type Access } from '../../src/chat/allowlist.ts';
import { forgetMail, handleOf, mailOf, nameMail, NO_HANDLES } from '../../src/chat/handles.ts';
import { takeIn } from '../../src/chat/inbound.ts';
import type { InboundMessage } from '../../src/chat/transport.ts';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import { getBot } from '../../src/storage/chat-bots.ts';
import { getConversation, setConversationAccount, setHandles } from '../../src/storage/chat-conversations.ts';
import { addEntry, listEntries } from '../../src/storage/chat-entries.ts';
import { finishMessage, getCursor, recoverInbox, startMessage, waitingMessages } from '../../src/storage/chat-inbox.ts';
import { claimLine, dueLines, endLine, nextLineAt, postponeLine } from '../../src/storage/chat-outbox.ts';
import { deleteOldChats } from '../../src/storage/chat-retention.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { hasCode, seedBot } from './chat-support.ts';
import { DAY, HOUR, hubHome } from './hub-support.ts';

const NOW = Date.UTC(2026, 5, 15, 12);
const access: Access = { enabled: true, discover: false, enabledAt: NOW - HOUR * 5, userIds: ['7001'], chatIds: ['7001', '-5'] };
const message = (more: Partial<InboundMessage> = {}): InboundMessage => ({ key: 'k1', userId: '7001', chatId: '7001', chatType: 'private', sentAt: NOW, isPerson: true, typed: 'hello', quoted: null, files: [], leftOut: null, ...more });

test('only a listed person in a listed chat of a running bot is admitted', () => {
  assert.equal(admit(message(), access, NOW), 'admitted');
  assert.equal(admit(message({ chatId: '-5' }), access, NOW), 'admitted');
  for (const more of [{ userId: '7002' }, { chatId: '7002' }, { userId: '7002', chatId: '-5' }]) assert.equal(admit(message(more), access, NOW), 'stranger');
  for (const other of [{ userIds: [] }, { chatIds: [] }, { enabled: false }, { discover: true }, { enabledAt: null }]) assert.equal(admit(message(), { ...access, ...other }, NOW), 'stranger');
  assert.equal(admit(message({ isPerson: false }), access, NOW), 'not_a_person');
  assert.equal(admit(message({ sentAt: NOW - HOUR }), access, NOW), 'admitted');
  assert.equal(admit(message({ sentAt: NOW - HOUR - 1 }), access, NOW), 'old');
  assert.equal(admit(message({ sentAt: NOW - 1000 }), { ...access, enabledAt: NOW }, NOW), 'old');
  // The second in which it was enabled.
  assert.equal(admit(message({ sentAt: NOW }), { ...access, enabledAt: NOW + 999 }, NOW + 1500), 'admitted');
});

test('names of mail only go up and never mean another mail', () => {
  let handles = NO_HANDLES;
  for (let id = 101; id <= 153; id += 1) handles = nameMail(handles, id).handles;
  assert.equal(mailOf(handles, 'm1'), null);
  assert.equal(mailOf(handles, 'm4'), 104);
  assert.equal(handleOf(handles, 153), 'm53');
  assert.deepEqual(nameMail(handles, 120), { handles, handle: 'm20' });
  assert.equal(nameMail(forgetMail(handles), 153).handle, 'm54');
  assert.equal(mailOf(handles, 'constructor'), null);
});

function home(t: TestContext) {
  const f = hubHome(t);
  seedBot(f.db, { accounts: ['a', 'b'], at: f.now() - DAY });
  const take = (messages: InboundMessage[], cursor?: string) => immediate(f.db, () => takeIn(f.db, 'bot', () => getBot(f.db, 'bot'), messages, cursor, f.now()));
  const lines = () => f.rows('SELECT text FROM chat_outbox ORDER BY id');
  return { ...f, take, lines };
}

test('messages and the cursor are stored together, each once, and strangers leave no text', (t) => {
  const f = home(t);
  const sentAt = f.now();
  const [conversation] = f.take([message({ sentAt }), message({ key: 'k2', sentAt, userId: '666', typed: 'secret canary' }), message({ key: 'k3', sentAt, isPerson: false, typed: 'canary' })], '1003');
  assert.deepEqual(f.take([message({ sentAt })]), []);
  assert.deepEqual(waitingMessages<{ typed: string }>(f.db, conversation!).map(({ payload }) => payload.typed), ['hello']);
  assert.equal(getCursor(f.db, 'bot')!.cursor, '1003');
  assert.deepEqual(f.rows('SELECT user_id, chat_id, count FROM chat_refused_senders'), ['666 7001 1']);
  for (const table of ['chat_inbox', 'chat_refused_senders', 'chat_entries', 'chat_outbox', 'audit_log']) assert.ok(!f.rows(`SELECT * FROM ${table}`).join().includes('canary'));
  assert.equal(getConversation(f.db, conversation!)!.accountId, 'a');
  f.db.prepare("UPDATE chat_bots SET enabled = 0 WHERE id = 'bot'").run();
  assert.throws(() => f.take([message({ key: 'k9', sentAt })]), hasCode('conflict'));
});

test('old messages and those above the limit get one line and are not acted on', (t) => {
  const f = home(t);
  f.take([1, 2, 3].map((n) => message({ key: `old${n}`, sentAt: f.now() - 2 * HOUR })));
  assert.deepEqual(f.lines(), [CHAT_TEXT.oldMessages(3)]);
  const [conversation] = f.take(Array.from({ length: 22 }, (_, n) => message({ key: `n${n}`, sentAt: f.now() })));
  assert.deepEqual(f.lines(), [CHAT_TEXT.oldMessages(3), CHAT_TEXT.inboxFull]);
  assert.equal(waitingMessages(f.db, conversation!).length, 20);
});

test('a message that was begun twice without an end is given up', (t) => {
  const f = home(t);
  const [conversation] = f.take([message({ sentAt: f.now() })]);
  const { id } = waitingMessages(f.db, conversation!)[0]!;
  assert.equal(startMessage(f.db, id), true);
  assert.equal(startMessage(f.db, id), false);
  assert.deepEqual(recoverInbox(f.db, 2), []);
  startMessage(f.db, id);
  assert.deepEqual(recoverInbox(f.db, 2), [conversation]);
  finishMessage(f.db, id);
  assert.deepEqual(f.rows("SELECT state, coalesce(payload_json, '-') FROM chat_inbox"), ['done -']);
});

test('entries belong to one account, and only the last forty stay', (t) => {
  const f = home(t);
  const [conversationId] = f.take([message({ sentAt: f.now() })]);
  for (let n = 1; n <= 45; n += 1) addEntry(f.db, { conversationId: conversationId!, accountId: 'a' }, { role: 'user', text: `t${n}`, hasMail: false, isTyped: true }, f.now());
  addEntry(f.db, { conversationId: conversationId!, accountId: 'b' }, { role: 'bot', text: 'other', hasMail: true, isTyped: false }, f.now());
  const texts = listEntries(f.db, { conversationId: conversationId!, accountId: 'a' }).map(({ text }) => text);
  assert.deepEqual([texts.length, texts[0], texts.at(-1)], [40, 't6', 't45']);
  setHandles(f.db, conversationId!, { next: 3, messages: { m1: 1, m2: 2 } });
  setConversationAccount(f.db, getConversation(f.db, conversationId!)!, 'b');
  assert.deepEqual(getConversation(f.db, conversationId!)!.handles, { next: 3, messages: {} });
});

test('a line never overtakes an earlier one of its conversation, and everything old goes', (t) => {
  const f = home(t);
  f.take([message({ key: 'a', sentAt: f.now() - 2 * HOUR })]);
  f.take([message({ key: 'b', sentAt: f.now() - 2 * HOUR })]);
  const [first] = dueLines(f.db, 'bot', f.now());
  assert.equal(claimLine(f.db, first!.id), true);
  assert.deepEqual(dueLines(f.db, 'bot', f.now()), []);
  postponeLine(f.db, first!.id, f.now() + 5000);
  assert.equal(nextLineAt(f.db, 'bot'), f.now() + 5000);
  assert.deepEqual(dueLines(f.db, 'bot', f.now()), []);
  claimLine(f.db, first!.id);
  endLine(f.db, first!.id, 'sent');
  assert.equal(dueLines(f.db, 'bot', f.now()).length, 1);
  deleteOldChats(f.db, f.now() + 8 * DAY);
  assert.deepEqual([f.rows('SELECT id FROM chat_outbox'), f.rows('SELECT id FROM chat_inbox')], [[], []]);
});
