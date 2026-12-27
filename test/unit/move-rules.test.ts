import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ApprovalPreview } from '../../src/app/write-services.ts';
import type { RuleAction, RuleMatch } from '../../src/domain/contracts/schemas.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import type { MailOptions } from '../support/mail.ts';
import { gmailHome, imapHome } from './support.ts';

const code = async ({ payloadSha256 }: ApprovalPreview) => payloadSha256.slice(0, 6);
const is = (expected: string) => (error: MailtrixError) => error.code === expected;

async function setup(t: TestContext) {
  const f = await imapHome(t, { extensions: ['MOVE', 'UIDPLUS'] }, ['INBOX', 'Work']);
  for (const [name, use] of [['Archive', '\\Archive'], ['Junk', '\\Junk'], ['Trash', '\\Trash'], ['Team', undefined]] as const) { const box = f.server.mailbox(name); if (use) box.specialUse = use; }
  f.server.mailbox('Work');
  await f.services.accounts.setWritePolicy('a', 'triage_actions', { confirm: async () => 'a' });
  const engine = await f.engine();
  await engine.runOnce({ force: true });
  return {
    ...f, engine,
    rule: (name: string, match: RuleMatch, action: RuleAction) => f.services.rules.addConfirmed({ name, match, action }, async () => name),
    pass: async (...mails: MailOptions[]) => { for (const one of mails) f.receive({ to: 'me@corp.test', ...one }); await engine.runOnce({ force: true }); },
    operations: () => f.rows('SELECT kind, coalesce(outcome, state) FROM operations ORDER BY id'),
    folder: (name: string) => f.server.mailbox(name).messages.length,
  };
}

test('mail move asks first, and takes the message out of every synced folder except the destination', async (t) => {
  const f = await setup(t);
  await f.pass({ subject: 'one' });
  const receipt = f.services.mail.move('1', 'Team');
  assert.deepEqual([f.folder('Team'), f.services.mail.move('1', 'Team').approvalId === receipt.approvalId, f.services.mail.move('1', 'Work').approvalId === receipt.approvalId], [0, true, false]);
  const { text } = f.services.approvals.show(receipt.approvalId);
  assert.match(text, /MOVE a message to another folder[\s\S]*goes to the folder:\n│ Team/);
  assert.equal((await f.services.approvals.approve(receipt.approvalId, code)).outcome, 'done');
  assert.deepEqual([f.folder('INBOX'), f.folder('Team')], [0, 1]);
  await f.pass({ subject: 'two' });
  const missing = f.services.mail.move('2', 'Nowhere');
  assert.equal((await f.services.approvals.approve(missing.approvalId, code)).outcome, 'failed:mailbox_missing');
  assert.throws(() => f.services.mail.move('2', 'Trash'), is('invalid_input'));
  assert.throws(() => f.services.mail.move('2', 'a\nb'), is('invalid_input'));
  await f.services.accounts.setWritePolicy('a', 'drafts_only');
  assert.throws(() => f.services.mail.move('2', 'Team'), is('write_not_allowed'));
});

test('a provider without folders refuses a move, also with every right', async (t) => {
  const f = await gmailHome(t);
  f.gmail.deliver('From: a@b.test\r\nSubject: s\r\n\r\nx\r\n');
  await f.services.accounts.setWritePolicy('a', 'triage_actions', { login: { method: 'loopback', prompt: (prompt) => { if (prompt.kind === 'url') void f.oauth.browse(prompt.url, { mailbox: f.gmail.address }); } }, confirm: async () => 'a' });
  await (await f.engine()).runOnce({ force: true });
  assert.throws(() => f.services.mail.move('1', 'Team'), is('unsupported'));
  assert.deepEqual(f.rows("SELECT actor, outcome FROM audit_log WHERE event = 'request.refused'"), ['cli failed:unsupported']);
  await assert.rejects(f.services.rules.addConfirmed({ name: 'r', match: { account_id: 'a' }, action: { move_to: 'Team' } }, async () => 'r'), is('invalid_input'));
});

test('of rules that take mail out of the inbox the more protective one wins, and a label comes first', async (t) => {
  const f = await setup(t);
  await assert.rejects(f.rule('without account', { subject_contains: 'x' }, { move_to: 'Team' }), is('invalid_input'));
  await assert.rejects(f.rule('both', { account_id: 'a' }, { move_to: 'Team', archive: true }), is('invalid_input'));
  await f.rule('archive', { account_id: 'a' }, { archive: true, apply_label: 'Seen' });
  await f.rule('move', { account_id: 'a', subject_contains: 'team' }, { move_to: 'Team' });
  await f.rule('later', { account_id: 'a', subject_contains: 'team' }, { move_to: 'Work' });
  await f.rule('quarantine', { account_id: 'a', subject_contains: 'bad' }, { quarantine: true });
  await f.pass({ subject: 'plain' });
  assert.deepEqual(f.operations(), ['label done', 'archive done']);
  await f.pass({ subject: 'team' });
  assert.deepEqual(f.operations().slice(2), ['label done', 'move done']);
  assert.deepEqual(f.server.mailbox('Team').messages.map(({ flags }) => [...flags].includes('Seen')), [true]);
  await f.pass({ subject: 'bad team' });
  assert.deepEqual(f.operations().slice(4), ['quarantine done']);
  assert.deepEqual(f.rows("SELECT dedup_key FROM operations WHERE kind = 'move'"), ['rule:move:2']);
  await f.pass({ subject: 'team', attachments: [{ name: 'invoice.pdf.exe', content: 'x' }] });
  assert.equal(f.operations().filter((row) => row.startsWith('move')).length, 1);
  assert.equal(f.services.audit.verify().ok, true);
});

test('a move waits while a label from before it is open, and a missing folder ends it without a change', async (t) => {
  const f = await setup(t);
  await f.rule('r', { account_id: 'a' }, { apply_label: 'Seen', move_to: 'Gone' });
  f.server.fault = ({ name }) => (name === 'UID STORE' ? { kind: 'reply', tagged: 'NO later' } : undefined);
  await f.pass({ subject: 'one' });
  assert.deepEqual(f.operations(), ['label pending', 'move pending']);
  f.server.fault = () => undefined;
  f.clock.advance(60 * 60 * 1000);
  await f.pass();
  assert.equal(f.operations()[0], 'label done');
  assert.match(f.operations()[1]!, /^move (failed:mailbox_missing|pending)$/);
  assert.deepEqual([f.folder('INBOX'), f.server.mailboxes.has('Gone')], [1, false]);
});
