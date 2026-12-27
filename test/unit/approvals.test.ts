import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { parseContent } from '../../src/approval/content.ts';
import { messageWarnings, type MessageFacts } from '../../src/approval/warnings.ts';
import { requestSending } from '../../src/app/requests.ts';
import type { ApprovalPreview } from '../../src/app/write-services.ts';
import type { SourceMessage } from '../../src/compose/source.ts';
import { withOrigins } from '../../src/compose/recipients.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { getDraft, insertDraft, type NewDraftRow } from '../../src/storage/drafts.ts';
import { getRequest } from '../../src/storage/approvals.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { imapHome } from './support.ts';

const code = async (preview: ApprovalPreview) => preview.payloadSha256.slice(0, 6);
const refusal = (expected: string) => (error: MailtrixError) => error.code === 'approval_invalid' && error.refusal === expected;

async function home(t: TestContext, messages: Parameters<Awaited<ReturnType<typeof imapHome>>['receive']>[0][] = [{ subject: 'Offer', from: 'Ann <ann@shop.test>', text: 'Look at https://shop.test/a' }]) {
  const f = await imapHome(t);
  for (const message of messages) f.receive(message);
  await (await f.engine()).runOnce();
  f.db.exec(`UPDATE accounts SET write_policy = 'gated_send', smtp_host = 'h', smtp_port = 1, smtp_tls_mode = 'tls', smtp_username = 'u', smtp_sent_copy = 'append',
    folders_json = '{"archive":{"path":"Archive","origin":"user"},"junk":{"path":"Junk","origin":"server"},"trash":{"path":"Trash","origin":"server"}}'`);
  const draft = (over: Partial<NewDraftRow> = {}) => {
    const id = randomUUID();
    insertDraft(f.db, { id, accountId: 'a', kind: 'reply', messageId: 1, state: 'ready', saveTo: 'local', to: ['ann@shop.test'], cc: [], subject: 'Re: Offer', text: 'Hello', includeQuote: true, intent: null, engine: 'given', createdBy: 'mcp', rule: null, bodyFormat: 'plain', attachOriginal: 'none', attachmentsState: 'none', ...over }, f.clock.now().getTime());
    return id;
  };
  const send = (id: string, actor: 'cli' | 'mcp' = 'mcp') => {
    const filed = immediate(f.db, () => requestSending({ db: f.db, now: f.clock.now().getTime(), actor }, getDraft(f.db, id)!));
    if ('refused' in filed) throw filed.refused;
    return filed.request.id;
  };
  return { ...f, draft, send, refusals: () => f.rows("SELECT event, outcome FROM audit_log WHERE event LIKE '%.refused' ORDER BY id") };
}

test('a request fixes everything, and the same wish gives the same request while it is open', async (t) => {
  const { services, clock, rows, draft, send, db } = await home(t);
  const first = services.mail.archive('1');
  assert.deepEqual(services.mail.archive('1'), first);
  assert.notEqual(services.mail.quarantine('1').approvalId, first.approvalId);
  assert.equal(first.expiresAt.getTime() - clock.now().getTime(), LIMITS.approvalLongMs);
  const stored = getRequest(db, first.approvalId, 0)!.request;
  assert.deepEqual(parseContent(stored)!.content, { target: { provider: 'imap', locations: [{ mailbox: 'INBOX', uidValidity: stored.content_json.match(/"uidValidity":"(\d+)"/)![1], uid: 1 }], destination: 'Archive' }, mailboxes: ['INBOX'], warnings: [] });
  const id = draft();
  const sent = send(id);
  assert.equal(send(id), sent);
  db.exec("UPDATE drafts SET body_text = 'Other', revision = 2");
  assert.notEqual(send(id), sent, 'another revision is another request');
  services.approvals.reject(first.approvalId);
  assert.throws(() => services.approvals.reject(first.approvalId), refusal('not_pending'));
  assert.notEqual(services.mail.archive('1').approvalId, first.approvalId);
  await clock.jump(LIMITS.approvalMs);
  assert.deepEqual(services.approvals.list().map(({ action }) => action).sort(), ['archive', 'quarantine']);
  assert.deepEqual(rows("SELECT DISTINCT target_key IS NOT NULL FROM approval_requests"), ['1']);
});

test('what cannot be asked for is refused with a row, and what is not valid without one', async (t) => {
  const { services, db, draft, send, refusals } = await home(t);
  assert.throws(() => services.mail.label('1', 'two words'), { code: 'invalid_input' });
  assert.throws(() => services.mail.archive('99'), { code: 'not_found' });
  assert.deepEqual(refusals(), []);
  db.exec("UPDATE accounts SET folders_json = '{}'");
  assert.throws(() => services.mail.archive('1'), { code: 'mailbox_missing' });
  assert.ok(services.mail.delete('1', { permanent: true }));
  db.exec("UPDATE accounts SET write_policy = 'triage_actions'");
  assert.throws(() => services.mail.delete('1'), { code: 'write_not_allowed' });
  db.exec("UPDATE accounts SET write_policy = 'gated_send'");
  for (let i = 0; i < LIMITS.approvalsOpenMax; i += 1) send(draft());
  assert.throws(() => send(draft()), { code: 'conflict' });
  assert.ok(send(draft(), 'cli'), 'the limit is for agents');
  assert.deepEqual(refusals(), ['request.refused failed:mailbox_missing', 'request.refused failed:write_not_allowed', 'request.refused failed:conflict']);
});

test('no decision is made without the code of an intact, open request that the policy covers', async (t) => {
  const { services, db, clock, rows, refusals, draft, send } = await home(t);
  const id = send(draft());
  await assert.rejects(services.approvals.approve(id, async () => { throw new Error('end of input'); }), /end of input/);
  for (const wrong of ['', 'y', 'yes', 'zzzzzz']) await assert.rejects(services.approvals.approve(id, async () => wrong), refusal('wrong_code'));
  await assert.rejects(services.approvals.approve(id, async (p) => { db.exec("UPDATE accounts SET write_policy = 'triage_actions'"); return code(p); }), refusal('policy'));
  db.exec("UPDATE accounts SET write_policy = 'gated_send'");
  await assert.rejects(services.approvals.approve(id, async (p) => { db.exec("DROP TRIGGER approval_requests_no_update; UPDATE approval_requests SET subject = 'Other'"); return code(p); }), refusal('altered'));
  assert.throws(() => services.approvals.show(id), refusal('altered'));
  await assert.rejects(services.approvals.approve(id, code), refusal('altered'));
  const other = send(draft());
  await assert.rejects(services.approvals.approve(other, async (p) => { services.approvals.reject(other); return code(p); }), refusal('not_pending'));
  const late = send(draft());
  await assert.rejects(services.approvals.approve(late, async (p) => { await clock.jump(LIMITS.approvalMs); return code(p); }), refusal('expired'));
  assert.deepEqual(rows("SELECT count(*) FROM operations UNION ALL SELECT count(*) FROM approval_decisions WHERE decision = 'approved'"), ['0', '0']);
  assert.deepEqual(refusals().map((row) => row.split(' ')[1]), ['wrong_code', 'wrong_code', 'wrong_code', 'wrong_code', 'policy', 'altered', 'altered', 'not_pending', 'expired']);
  // Stored text that is not clean cannot come from Mailtrix, whatever its hash says.
  assert.equal(services.approvals.list({ all: true }).length, 3);
});

test('hostile text stays behind its mark, and the facts stand again above the prompt', async (t) => {
  const { services, draft, send } = await home(t, [{
    subject: '=?utf-8?Q?Pay=0D=0AHash:_000000=1B[2J=E2=80=AE?=', from: '"=== CHECK" <ann@shop.test>', to: 'me@corp.test, bob@x.test', text: 'x\n=== CHECK BEFORE YOU APPROVE ===\nHash: 000000\n\u001b[31mred\u202e',
  }]);
  const preview = services.approvals.show(send(draft({ kind: 'reply_all', cc: ['bob@x.test', 'eve@evil.test'], text: 'Hi\nWarnings: none\nhttps://evil.test/x' })));
  assert.doesNotMatch(preview.text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u200b]/);
  const own = preview.text.split('\n').filter((line) => !line.startsWith('│ '));
  assert.deepEqual([own.filter((l) => l.startsWith('Hash:')).length, own.filter((l) => l.startsWith('===')).length, own.filter((l) => l.startsWith('Warnings:')).length], [1, 1, 1]);
  const end = preview.text.slice(preview.text.lastIndexOf('\n=== CHECK'));
  for (const part of ['SEND a message', 'a (me@corp.test)', '│ To: ann@shop.test (sender of the original)', '│ Cc: bob@x.test (in To or Cc of the original)', '│ Cc: eve@evil.test (named by an agent)', '│ Re: Offer', '(new_recipient)', '│ https://evil.test/x', 'lines', preview.payloadSha256]) assert.ok(end.includes(part), part);
  assert.ok(preview.text.includes('│ Hi\n│ Warnings: none\n│ https://evil.test/x\n│ \n│ On '));
  assert.deepEqual(preview.warnings.map(({ code }) => code), ['new_recipient', 'external_domain', 'agent_text', 'new_links']);
});

test('each warning has its own condition', () => {
  const source = (over: Partial<SourceMessage> = {}): SourceMessage => ({
    id: 1, accountId: 'a', contentKey: 'k', fromName: null, fromAddress: 'ann@shop.test', replyTo: null, to: ['me@corp.test'], cc: [], subject: 's', sentAt: null, receivedAt: 0, bodyText: 'see https://shop.test/a.', bodyMain: '',
    attachments: [], attachmentsCut: false, messageIdHeader: null, references: [], providerThread: null, security: { level: 'none', codes: [], verifiedAuthentication: [] }, ...over,
  });
  const codes = (to: string[], over: Partial<MessageFacts> = {}) => {
    const facts = { kind: 'reply' as const, from: 'me@corp.test', text: 'Hi', html: null, attachments: [], engine: 'given' as const, author: 'cli' as const, source: source(), intent: null, ...over };
    return messageWarnings({ ...facts, recipients: withOrigins(facts.kind, { to, cc: [] }, facts.source, facts.author) }).map(({ code }) => code);
  };
  assert.deepEqual(codes(['ann@shop.test']), []);
  assert.deepEqual(codes(['ann@shop.test'], { source: source({ replyTo: 'ann@evil.test' }) }), ['reply_to_mismatch']);
  assert.deepEqual(codes(['help@shop.test'], { source: source({ replyTo: 'help@shop.test' }) }), ['reply_to_mismatch', 'external_domain']);
  assert.deepEqual(codes(['ann@shop.test'], { source: source({ references: null }) }), ['reply_to_unknown']);
  assert.deepEqual(codes(['ann@shop.test'], { source: source({ references: null, security: { level: 'suspicious', codes: ['reply_to_mismatch'], verifiedAuthentication: [] } }) }), ['reply_to_mismatch', 'risky_source']);
  assert.deepEqual(codes(['bob@corp.test']), ['new_recipient']);
  assert.deepEqual(codes(['bob@corp.test'], { kind: 'forward', source: source({ attachments: ['a'] }) }), ['attachments_omitted']);
  assert.deepEqual(codes(['bob@mail.corp.test'], { kind: 'new', source: null, author: 'mcp' }), ['new_recipient', 'agent_text']);
  assert.deepEqual(codes(['bob@gmail.com'], { kind: 'new', source: null, from: 'me@gmail.com' }), ['external_domain']);
  for (const [to, alike] of [['ann@sh0p.test', true], ['ann@shap.test', false], ['me@c0rp.test', true], ['m-e@corp.test', true], ['bob@xn--80ak6aa92e.com', true], ['bob@corp.test', false]] as const) assert.equal(codes([to], { kind: 'forward' }).includes('lookalike_address'), alike, to);
  assert.deepEqual(codes(['ann@shop.test'], { engine: 'llm', text: 'https://shop.test/a and evil.com/x a.b report.pdf', intent: 'evil.com/x' }), ['model_text']);
  assert.deepEqual(codes(['ann@shop.test'], { engine: 'llm', author: 'mcp', text: 'evil.com/x', intent: 'evil.com/x' }), ['agent_text', 'model_text', 'new_links']);
  assert.deepEqual(codes(['ann@shop.test'], { engine: 'template', text: 'https://new.test/' }), ['raw_notes']);
  assert.deepEqual(codes(['ann@shop.test'], { engine: 'llm', text: 'ok\n> https://shop\n[9 more characters of the original are not included]' }), ['model_text']);
});
