import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { carryOutConfirmed } from '../../src/app/confirmed.ts';
import { recoverChats, sweepChats } from '../../src/app/chat-recovery.ts';
import { instructionsInForce } from '../../src/app/instruction-state.ts';
import { replaceInstructions } from '../../src/app/instruction-service.ts';
import { requestAction } from '../../src/app/requests.ts';
import { answerCode, propose, type Proposed } from '../../src/chat/confirm.ts';
import type { ChatCheckpoint } from '../../src/chat/context.ts';
import { replacedNow } from '../../src/chat/local-changes.ts';
import type { SendOutcome } from '../../src/chat/transport.ts';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { readSource } from '../../src/storage/source-messages.ts';
import { Writer } from '../../src/storage/writer.ts';
import { approving, chatContext, seedBot, seedConversation, seedInbox } from './chat-support.ts';
import { hubHome } from './hub-support.ts';
import { imapHome } from './support.ts';

/** Mail in the database only: enough for changes inside of Mailtrix. */
function local(t: TestContext) {
  const f = hubHome(t);
  seedBot(f.db);
  const conversation = seedConversation(f.db);
  const message = f.mail({ subject: 'one', category: 'newsletter' });
  let died: string | null = null;
  const chat = chatContext(f, { reach: async (name) => { if (name === died) throw new Error('killed'); } });
  const inbox = () => seedInbox(f.db, conversation, f.now());
  const category = (to: 'work' | 'social' = 'work') => propose(chat.context, conversation, inbox(), (): Proposed => {
    const value = { message_id: message, category: to };
    return { accountId: 'a', local: { kind: 'category', content: { value, replaces: replacedNow(f.db, f.home, { kind: 'category', value }) } } };
  });
  const code = () => CODE_LINE.exec(chat.said.at(-1)!.text)![1]!;
  const wrong = () => (code() === '000000' ? '000001' : '000000');
  return {
    ...f, ...chat, conversation, message, inbox, category, code, wrong, die: (name: ChatCheckpoint | null) => { died = name; }, answer: (text: string) => answerCode(chat.context, { id: inbox(), conversationId: conversation, sentAt: f.now() }, text),
    confirmations: () => f.rows('SELECT kind, state, reason, attempts FROM chat_confirmations ORDER BY created_at, id'),
    own: () => f.rows('SELECT user_category FROM triage_results').join(),
    events: () => f.rows("SELECT actor, event, coalesce(outcome, '-') FROM audit_log WHERE event LIKE 'confirmation.%' OR event = 'message.categorized' ORDER BY id"),
  };
}

test('a change waits for its code, happens once, and the code is of no use afterwards', async (t) => {
  const f = local(t);
  assert.equal(await f.category(), null);
  assert.equal(f.own(), '-');
  const code = f.code();
  assert.equal(f.db.prepare('SELECT substr(sha256, 1, 6) AS code FROM chat_confirmations').get()!['code'], code);
  assert.equal(await f.answer(code), null);
  assert.equal(f.own(), 'work');
  assert.deepEqual(f.lines(), ['Done.']);
  await f.answer(code);
  assert.equal(f.lines().at(-1), CHAT_TEXT.nothingWaiting);
  assert.deepEqual(f.events(), ['chat confirmation.shown -', 'chat confirmation.accepted -', 'chat message.categorized -', 'chat confirmation.finished done', 'chat confirmation.refused nothing_waiting']);
  assert.ok(f.db.prepare('SELECT count(*) AS n FROM chat_inbox WHERE payload_json IS NOT NULL').get()!['n'] === 0);
});

test('wrong codes are counted, and the fifth ends it', async (t) => {
  const f = local(t);
  await f.category();
  const code = f.code();
  for (const left of [4, 3, 2, 1]) { await f.answer(f.wrong()); assert.equal(f.lines().at(-1), CHAT_TEXT.wrongCode(left)); }
  await f.answer(f.wrong());
  assert.equal(f.lines().at(-1), CHAT_TEXT.ended.attempts);
  await f.answer(code);
  assert.equal(f.lines().at(-1), `${CHAT_TEXT.nothingWaiting}\n${CHAT_TEXT.ended.attempts}`);
  assert.equal(f.own(), '-');
  assert.deepEqual(f.confirmations(), ['category ended attempts 5']);
});

test('a code counts for 15 minutes, not after the clock was set back, and only for the newest proposal', async (t) => {
  const f = local(t);
  await f.category();
  const first = f.code();
  await f.category('social');
  await f.answer(first);
  assert.equal(f.lines().at(-1), CHAT_TEXT.wrongCode(4));
  f.clock.jump(15 * 60_000);
  await f.answer(f.code());
  assert.equal(f.lines().at(-1), CHAT_TEXT.ended.expired);
  await f.category();
  f.clock.jump(-60_000);
  await f.answer(f.code());
  assert.equal(f.lines().at(-1), CHAT_TEXT.ended.expired);
  assert.equal(f.own(), '-');
  assert.deepEqual(f.confirmations().sort(), ['category ended expired 0', 'category ended expired 1', 'category ended superseded 0']);
});

test('whatever changed since the preview voids the code', async (t) => {
  const f = local(t);
  const voided = async (change: () => void, reason: 'changed' | 'revoked') => {
    await f.category();
    change();
    await f.answer(f.code());
    assert.equal(f.lines().at(-1), CHAT_TEXT.ended[reason]);
  };
  await voided(() => f.db.prepare("UPDATE triage_results SET user_category = 'social'").run(), 'changed');
  await voided(() => f.db.prepare("UPDATE triage_results SET user_category = NULL, category = 'promotion'").run(), 'changed');
  await voided(() => f.db.prepare("UPDATE messages SET subject = 'two'").run(), 'changed');
  await voided(() => f.db.prepare('DELETE FROM triage_results').run(), 'changed');
  await voided(() => f.db.prepare("INSERT INTO chat_allowed VALUES ('bot', 'user', '7002')").run(), 'revoked');
  assert.deepEqual(f.events().filter((row) => row.includes('categorized')), []);
});

test('the code counts only once every part has clearly arrived', async (t) => {
  const f = local(t);
  const outcomes: SendOutcome[] = [{ kind: 'unknown', code: 'timeout' }];
  f.state.answer = async () => outcomes.shift() ?? { kind: 'sent' };
  await f.category();
  assert.deepEqual([f.said.length, f.lines()], [0, [CHAT_TEXT.ended.not_shown]]);
  outcomes.push({ kind: 'rejected', code: 'channel_rejected' });
  await f.category();
  assert.deepEqual(f.confirmations().sort(), ['category ended not_shown 0', 'category ended not_shown 0']);
  // The service asked to wait, so it did not take the part.
  outcomes.push({ kind: 'retry', code: 'rate_limited', retryAfterMs: 10 });
  await f.category();
  assert.match(f.confirmations().join(), /waiting/);
  // While a part is on its way there is no answer yet.
  let release = () => {};
  f.state.answer = () => new Promise((resolve) => { release = () => resolve({ kind: 'sent' }); });
  const showing = f.category('social');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const code = String(f.db.prepare("SELECT substr(sha256, 1, 6) AS code FROM chat_confirmations WHERE state = 'preparing'").get()!['code']);
  await f.answer(code);
  assert.equal(f.lines().at(-1), CHAT_TEXT.notShownYet);
  // Somebody who answers at once is faster than the service.
  const answered = f.answer(code);
  setTimeout(() => release(), 20);
  await Promise.all([showing, answered]);
  assert.equal(f.own(), 'social');
});

test('after a crash nothing that was being shown counts, and nothing confirmed runs again', async (t) => {
  const f = local(t);
  const recover = () => immediate(f.db, () => recoverChats(f.db, f.home, f.now()));
  for (const point of ['chat.proposed', 'chat.part_sent'] as const) {
    f.die(point);
    await assert.rejects(f.category(), /killed/);
    f.die(null);
    recover();
    assert.equal(f.lines().at(-1), CHAT_TEXT.ended.not_shown);
  }
  await f.category();
  f.die('chat.before_decision');
  await assert.rejects(f.answer(f.code()), /killed/);
  recover();
  assert.equal(f.own(), '-');
  f.die('chat.decided');
  await assert.rejects(f.answer(f.code()), /killed/);
  recover();
  assert.equal(f.own(), 'work');
  assert.equal(f.lines().at(-1), 'Done.');
});

test('the sweep ends what is over without a word', async (t) => {
  const f = local(t);
  await f.category();
  f.clock.jump(16 * 60_000);
  immediate(f.db, () => sweepChats(f.db, f.home, f.now(), () => false));
  assert.deepEqual([f.confirmations(), f.lines()], [['category ended expired 0'], []]);
  await f.answer(f.code());
  assert.equal(f.lines().at(-1), `${CHAT_TEXT.nothingWaiting}\n${CHAT_TEXT.ended.expired}`);
});

test('the instructions change only from the text that was compared', async (t) => {
  const f = local(t);
  const { sha256 } = instructionsInForce(f.db, f.home);
  const propose_ = (text: string, replaces = sha256) => propose(f.context, f.conversation, f.inbox(), (): Proposed => ({ accountId: null, local: { kind: 'instructions', content: { value: { text }, replaces } } }));
  const deps = { approving: approving({ ...f }), writer: new Writer(f.db, () => {}), checkpointNow: () => {}, stop: f.stop.signal, abort: f.stop.signal, assertAlive: () => {}, reach: async () => {} };
  await propose_('be brief\n');
  const accepted = await f.answer(f.code());
  // Changed by hand between the code and the work.
  replaceInstructions({ db: f.db, home: f.home, now: f.now, checkpointNow: () => {} }, 'by hand\n', { origin: 'cli' });
  await carryOutConfirmed(deps, accepted!.accepted);
  assert.equal(instructionsInForce(f.db, f.home).text, 'by hand\n');
  assert.match(f.lines().at(-1)!, /^It was not done\.\n/);
  await propose_('be brief\n', instructionsInForce(f.db, f.home).sha256);
  await carryOutConfirmed(deps, (await f.answer(f.code()))!.accepted);
  assert.equal(instructionsInForce(f.db, f.home).text, 'be brief\n');
  assert.match(f.lines().at(-1)!, /^Done\.\nRevision: \d+$/);
  assert.deepEqual(f.rows('SELECT via_chat FROM instruction_revisions ORDER BY id').at(-1), '1');
  // Confirmed, and the process died before or after the file was replaced.
  await propose_('third\n', instructionsInForce(f.db, f.home).sha256);
  await f.answer(f.code());
  immediate(f.db, () => recoverChats(f.db, f.home, f.now()));
  assert.equal(f.lines().at(-1), CHAT_TEXT.ended.interrupted);
});

test('a batch runs in order, goes on after a failure, and stops for a revoked user', async (t) => {
  const f = await imapHome(t, { extensions: ['MOVE', 'UIDPLUS'] });
  f.server.mailbox('Archive');
  await f.services.accounts.setFolder('a', 'archive', 'Archive');
  await f.services.accounts.setWritePolicy('a', 'triage_actions', { confirm: async () => 'a' });
  for (const subject of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) f.receive({ from: 'Ann <ann@shop.test>', subject, text: 'Hello' });
  await (await f.engine()).runOnce({ force: true });
  seedBot(f.db);
  const now = () => f.clock.now().getTime();
  const conversation = seedConversation(f.db);
  const chat = chatContext(f);
  let after = async (_count: number) => {};
  let count = 0;
  const deps = { approving: approving(f), writer: new Writer(f.db, () => {}), checkpointNow: () => {}, stop: chat.stop.signal, abort: chat.stop.signal, assertAlive: () => {}, reach: async (name: string) => { if (name === 'chat.request_done') await after(count += 1); } };
  const archive = (...messages: number[]) => propose(chat.context, conversation, seedInbox(f.db, conversation, now()), (): Proposed => {
    const requests = [];
    for (const message of messages) {
      const filed = requestAction({ db: f.db, now: now(), actor: 'chat' }, readSource(f.db, message)!, { action: 'archive' });
      if ('refused' in filed) return { refused: filed.refused, about: `m${message}: `, filed: requests };
      requests.push(filed.request);
    }
    return { accountId: 'a', requests };
  });
  const answer = async () => { const code = CODE_LINE.exec(chat.said.at(-1)!.text)![1]!; return answerCode(chat.context, { id: seedInbox(f.db, conversation, now()), conversationId: conversation, sentAt: now() }, code); };
  const states = () => f.rows("SELECT coalesce(d.decision, 'open') FROM approval_requests r LEFT JOIN approval_decisions d ON d.request_id = r.id ORDER BY r.target_message_id").join(' ');

  assert.equal(await archive(1, 2, 3), null);
  after = async (done) => { if (done === 1) f.server.mailbox('INBOX').messages.splice(0, 1); };
  await carryOutConfirmed(deps, (await answer())!.accepted);
  assert.equal(chat.lines().at(-1), 'Only a part was done.\nnumber 1: done\nnumber 2: not done: the message is not there any more\nnumber 3: done');
  // A user who may not speak any more, in the middle of the run.
  count = 0;
  after = async (done) => { if (done === 1) f.db.prepare("DELETE FROM chat_allowed WHERE kind = 'user'").run(); };
  await archive(4, 5, 6);
  await carryOutConfirmed(deps, (await answer())!.accepted);
  assert.equal(states(), 'approved approved approved approved rejected rejected');
  assert.match(chat.lines().at(-1)!, /^Only a part was done\.\nnumber 1: done\nnumber 2: not done: The settings of this bot were changed\./);
  assert.deepEqual(f.rows("SELECT outcome FROM audit_log WHERE event = 'approval.rejected'"), ['revoked', 'revoked']);
  assert.equal(verifyChain(f.db).brokenAt, null);
});

test('one refused message of a batch leaves nothing open', async (t) => {
  const f = local(t);
  f.db.prepare(`UPDATE accounts SET write_policy = 'triage_actions', folders_json = '{"archive":{"path":"Archive","source":"user"}}' WHERE id = 'a'`).run();
  const second = f.mail();
  const make = (fail: boolean): Proposed => {
    const request = (id: number) => requestAction({ db: f.db, now: f.now(), actor: 'chat' }, readSource(f.db, id)!, { action: 'archive' });
    const first = request(f.message);
    if ('refused' in first) throw first.refused;
    if (fail) f.db.prepare("UPDATE accounts SET write_policy = 'drafts_only' WHERE id = 'a'").run();
    const other = request(second);
    return 'refused' in other ? { refused: other.refused, about: 'm2: ', filed: [first.request] } : { accountId: 'a', requests: [first.request, other.request] };
  };
  assert.match((await propose(f.context, f.conversation, f.inbox(), () => make(true)))!, /^m2: the write policy/);
  assert.deepEqual([f.rows('SELECT decision FROM approval_decisions'), f.confirmations(), f.said.length], [['rejected'], [], 0]);
  // A policy that was lowered after the preview.
  f.db.prepare("UPDATE accounts SET write_policy = 'triage_actions' WHERE id = 'a'").run();
  await propose(f.context, f.conversation, f.inbox(), () => make(false));
  f.db.prepare("UPDATE accounts SET write_policy = 'drafts_only' WHERE id = 'a'").run();
  assert.equal(await f.answer(f.code()), null);
  assert.deepEqual(f.confirmations(), ['batch ended changed 0']);
  assert.deepEqual(f.rows('SELECT decision, count(*) FROM approval_decisions GROUP BY decision'), ['rejected 3']);
});
