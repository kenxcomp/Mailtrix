import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { approveConfirmed } from '../../src/app/approve.ts';
import { prepareDraft, viewDraft } from '../../src/app/drafts.ts';
import { instructionsInForce } from '../../src/app/instruction-state.ts';
import { replaceInstructions } from '../../src/app/instruction-service.ts';
import { requestAction, requestSending, toReceipt } from '../../src/app/requests.ts';
import { addRule, findRule, removeRule, setRuleEnabled } from '../../src/app/rulebook-changes.ts';
import { assignSection } from '../../src/app/section-service.ts';
import type { ApprovalPreview } from '../../src/app/write-services.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { getRequest } from '../../src/storage/approvals.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { endConfirmation, getConfirmation } from '../../src/storage/chat-confirmations.ts';
import { digestOf } from '../../src/instructions/source.ts';
import { editDraft, getDraft, insertDraft } from '../../src/storage/drafts.ts';
import { NoticeSearch } from '../../src/storage/notices.ts';
import { readSource } from '../../src/storage/source-messages.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { Writer } from '../../src/storage/writer.ts';
import { approving, seedBot, seedConfirmation, seedConversation } from './chat-support.ts';
import { hubHome } from './hub-support.ts';
import { imapHome } from './support.ts';

const refusal = (expected: string) => (error: MailtrixError) => error.refusal === expected;
const code = async ({ payloadSha256 }: ApprovalPreview) => payloadSha256.slice(0, 6);
const alive = () => ({ stop: new AbortController().signal, assertAlive: () => {} });

/** An IMAP account with a bot, a conversation and three mails, of which each request is made by the chat. */
async function chatting(t: TestContext) {
  const f = await imapHome(t, { extensions: ['MOVE', 'UIDPLUS'] });
  f.server.mailbox('Archive');
  await f.services.accounts.setFolder('a', 'archive', 'Archive');
  await f.services.accounts.setWritePolicy('a', 'triage_actions', { confirm: async () => 'a' });
  for (const subject of ['one', 'two', 'three']) f.receive({ from: 'Ann <ann@shop.test>', subject, text: 'Hello' });
  await (await f.engine()).runOnce({ force: true });
  seedBot(f.db);
  const conversation = seedConversation(f.db);
  const now = () => f.clock.now().getTime();
  const archive = (message: number, actor: 'chat' | 'mcp' | 'cli' = 'chat') => immediate(f.db, () => toReceipt(requestAction({ db: f.db, now: now(), actor }, readSource(f.db, message)!, { action: 'archive' }))).approvalId;
  const events = (id: string) => f.rows(`SELECT actor, event, coalesce(outcome, '-') FROM audit_log WHERE approval_id = '${id}' ORDER BY id`);
  return { ...f, conversation, now, archive, events, context: approving(f) };
}

test('a confirmation of a chat carries out its own requests, once each, as the actor chat', async (t) => {
  const { db, conversation, now, archive, events, context, server } = await chatting(t);
  const [first, second, foreign] = [archive(1), archive(2), archive(3)];
  const c = seedConfirmation(db, { conversation, requests: [first, second], state: 'accepted', now: now() });
  const before = server.mailbox('INBOX').messages.length;
  assert.equal((await approveConfirmed(context, first, c.id, alive())).outcome, 'done');
  assert.equal((await approveConfirmed(context, second, c.id, alive())).outcome, 'done');
  assert.equal(server.mailbox('INBOX').messages.length, before - 2);
  await assert.rejects(approveConfirmed(context, first, c.id, alive()), refusal('not_pending'));
  await assert.rejects(approveConfirmed(context, foreign, c.id, alive()), refusal('confirmation'));
  assert.deepEqual(events(first), ['chat approval.requested -', 'chat approval.approved -', 'chat operation.started -', 'chat operation.finished done', 'chat approval.refused not_pending']);
  assert.deepEqual(events(foreign), ['chat approval.requested -', 'chat approval.refused confirmation']);
  assert.equal(verifyChain(db).brokenAt, null);
});

test('without the accepted confirmation, or after the bot was changed, nothing is carried out', async (t) => {
  const { db, conversation, now, archive, context, server } = await chatting(t);
  const waiting = seedConfirmation(db, { conversation, requests: [archive(1)], now: now() });
  const request = db.prepare('SELECT request_id FROM chat_confirmation_requests').get()!['request_id'] as string;
  await assert.rejects(approveConfirmed(context, request, waiting.id, alive()), refusal('confirmation'));
  immediate(db, () => endConfirmation(db, waiting, 'rejected', now()));
  for (const change of ["DELETE FROM chat_allowed WHERE kind = 'user'", "UPDATE chat_bots SET content = 'metadata'", 'UPDATE chat_bots SET enabled = 0']) {
    db.exec("INSERT INTO chat_allowed SELECT 'bot', 'user', '7001' WHERE NOT EXISTS (SELECT 1 FROM chat_allowed WHERE kind = 'user')");
    const id = archive(2);
    const c = seedConfirmation(db, { conversation, requests: [id], state: 'accepted', now: now() });
    db.exec(change);
    await assert.rejects(approveConfirmed(context, id, c.id, alive()), refusal('confirmation'));
    assert.equal(getRequest(db, id, now())!.status.state, 'pending');
  }
  assert.equal(server.count('UID MOVE') + server.count('UID COPY') + server.count('UID STORE'), 0);
});

test('a dead daemon and one that is told to stop carry out nothing', async (t) => {
  const { db, conversation, now, archive, context } = await chatting(t);
  const id = archive(1);
  const c = seedConfirmation(db, { conversation, requests: [id], state: 'accepted', now: now() });
  await assert.rejects(approveConfirmed(context, id, c.id, { ...alive(), assertAlive: () => { throw new Error('dead'); } }), /dead/);
  assert.equal(getRequest(db, id, now())!.status.state, 'pending');
});

test('deciding at the terminal ends the confirmation and rejects the rest of its batch', async (t) => {
  const { db, conversation, now, archive, events, services } = await chatting(t);
  const batch = [archive(1), archive(2)];
  const approved = seedConfirmation(db, { conversation, requests: batch, now: now() });
  assert.equal((await services.approvals.approve(batch[0]!, code)).outcome, 'done');
  assert.deepEqual([getConfirmation(db, approved.id)!.state, getConfirmation(db, approved.id)!.reason], ['ended', 'withdrawn']);
  assert.deepEqual(events(batch[1]!), ['chat approval.requested -', 'cli approval.rejected withdrawn']);
  const other = archive(3);
  const rejected = seedConfirmation(db, { conversation, requests: [other], state: 'preparing', now: now() });
  services.approvals.reject(other);
  assert.equal(getConfirmation(db, rejected.id)!.reason, 'withdrawn');
  assert.deepEqual(events(other), ['chat approval.requested -', 'cli approval.rejected -']);
});

test('a chat shares no request with anybody, and what it shows is not announced', async (t) => {
  const { db, conversation, now, archive } = await chatting(t);
  const agent = archive(1, 'mcp');
  const [mine, again] = [archive(1), archive(1)];
  assert.equal(new Set([agent, mine, again]).size, 3);
  assert.equal(archive(1, 'cli'), agent);
  const count = async () => {
    const owner = { id: 'a', generation: String(db.prepare('SELECT generation FROM accounts').get()!['generation']) };
    db.exec('DELETE FROM notice_cursors; DELETE FROM notifications');
    await new NoticeSearch(db, new Writer(db, () => {}), owner, now).run();
    return Number(JSON.parse(String(db.prepare("SELECT topic_json FROM notifications WHERE topic = 'approval_waiting'").get()?.['topic_json'] ?? '{"count":0}')).count);
  };
  assert.equal(await count(), 3);
  seedConfirmation(db, { conversation, requests: [mine], now: now() });
  assert.equal(await count(), 2);
});

test('a draft of a chat may wait for its text, and knows which recipients the user typed', async (t) => {
  const f = hubHome(t);
  const { db, now } = f;
  const id = f.mail({ body: 'Look at https://evil.test/pay' });
  const insert = (input: Parameters<typeof prepareDraft>[2], typed: string[] = []) => immediate(db, () => {
    const row = prepareDraft(db, 'chat', input);
    insertDraft(db, { ...row, typed }, now());
    return getDraft(db, row.id)!;
  });
  const empty = insert({ accountId: 'a', kind: 'reply', messageId: String(id) });
  assert.deepEqual([empty.createdBy, empty.state, empty.text], ['chat', 'ready', '']);
  for (const actor of ['chat', 'cli'] as const) assert.throws(() => immediate(db, () => requestSending({ db, now: now(), actor }, empty)), /no text yet/);
  const draft = insert({ accountId: 'a', kind: 'new', to: ['typed@else.test', 'found@else.test'], subject: 's', body: 'text' }, ['typed@else.test']);
  assert.deepEqual(viewDraft(db, draft).warnings.find((warning) => warning.code === 'new_recipient')!.values, ['typed@else.test', 'found@else.test']);
  immediate(db, () => editDraft(db, 'chat', draft, { to: ['typed@else.test'], written: { text: 'See https://evil.test/pay', engine: 'llm' } }, now()));
  const changed = getDraft(db, draft.id)!;
  assert.deepEqual([changed.revision, changed.to, changed.typed, changed.engine], [2, ['typed@else.test'], ['typed@else.test'], 'llm']);
  assert.ok(viewDraft(db, changed).warnings.some(({ code: seen }) => seen === 'new_links'));
  assert.deepEqual(f.rows("SELECT actor, event FROM audit_log WHERE event LIKE 'draft.%' ORDER BY id"), ['chat draft.created', 'chat draft.created', 'chat draft.changed']);
  assert.equal(f.services.drafts.get(draft.id).createdBy, 'chat');
});

test('instructions, rules and sections can be changed in the name of a chat', async (t) => {
  const f = hubHome(t);
  const { db, home, now, services } = f;
  const before = instructionsInForce(db, home);
  const change = (text: string, basedOn: string) => replaceInstructions({ db, home, now, checkpointNow: () => {} }, text, { origin: 'chat', basedOn });
  const revision = change('Answer in English.\n', before.sha256);
  assert.deepEqual([revision.origin, instructionsInForce(db, home).sha256], ['chat', digestOf('Answer in English.\n')]);
  assert.equal(services.instructions.history()[0]!.origin, 'chat');
  assert.throws(() => change('Other\n', before.sha256), /changed meanwhile/);
  assert.throws(() => replaceInstructions({ db, home, now, checkpointNow: () => {} }, 'x\n', { origin: 'chat' }, () => { throw new Error('dead'); }), /dead/);

  const list = f.mail({ list: 'news.test' });
  assert.ok(list > 0);
  services.sections.add({ id: 'reading', title: 'Reading' });
  const rule = immediate(db, () => {
    assignSection(db, 'chat', now(), 1, 'reading');
    const id = addRule(db, 'chat', now(), { name: 'r', match: { account_id: 'a' }, action: { archive: true } }, randomUUID());
    setRuleEnabled(db, 'chat', now(), id, false);
    setRuleEnabled(db, 'chat', now(), id, true, randomUUID());
    return id;
  });
  assert.ok(findRule(db, rule).authorization);
  immediate(db, () => removeRule(db, 'chat', now(), rule));
  assert.deepEqual(f.rows("SELECT json_extract(detail_json, '$.action') FROM audit_log WHERE actor = 'chat' AND event IN ('digest.changed','rulebook.changed') ORDER BY id"),
    ['subscription.assign', 'rule.add', 'rule.disable', 'rule.enable', 'rule.remove']);
});
