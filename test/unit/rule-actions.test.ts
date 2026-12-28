import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { ActionWorker, type ActionContext } from '../../src/app/action-worker.ts';
import { prepareDraft } from '../../src/app/drafts.ts';
import { targetOf } from '../../src/app/requests.ts';
import { actOnMail, needsQuestion } from '../../src/app/rule-actions.ts';
import { Vitals } from '../../src/app/vitals.ts';
import type { RuleAction, RuleMatch } from '../../src/domain/contracts/schemas.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { OperationOutcome, WritePolicy } from '../../src/domain/contracts/writes.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import { formatNotification } from '../../src/notify/format.ts';
import { getAccount } from '../../src/storage/accounts.ts';
import { approveRequest, insertRequest, rejectRequest } from '../../src/storage/approvals.ts';
import { writeAudit } from '../../src/storage/audit.ts';
import { claimDraft, insertDraft } from '../../src/storage/drafts.ts';
import { NoticeSearch } from '../../src/storage/notices.ts';
import { endOperation, failedQuarantines, getOperation, pendingOperations, queueOperation, startApproved } from '../../src/storage/operations.ts';
import { loadRulebook } from '../../src/storage/rulebook.ts';
import { readSource } from '../../src/storage/source-messages.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { readWriteSettings } from '../../src/storage/write-settings.ts';
import { Writer } from '../../src/storage/writer.ts';
import { matches } from '../../src/triage/rule-engine.ts';
import { mail, type MailOptions } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { gmailHome, imapHome } from './support.ts';

const MALWARE = { attachments: [{ name: 'invoice.pdf.exe', content: 'x' }] };

async function setup(t: TestContext, { policy = 'triage_actions', junk = true, mailboxes = ['INBOX'] }: { policy?: WritePolicy; junk?: boolean; mailboxes?: string[] } = {}) {
  const f = await imapHome(t, { extensions: ['MOVE', 'UIDPLUS'] }, mailboxes);
  for (const name of mailboxes) f.server.mailbox(name);
  f.server.mailbox('Archive').specialUse = '\\Archive';
  if (junk) f.server.mailbox('Junk').specialUse = '\\Junk';
  if (policy !== 'read_only') await f.services.accounts.setWritePolicy('a', policy, { confirm: async () => 'a' });
  const engine = await f.engine();
  await engine.runOnce({ force: true });
  return {
    ...f, engine,
    rule: (name: string, match: RuleMatch, action: RuleAction) => f.services.rules.addConfirmed({ name, match, action }, async () => name),
    pass: async (...mails: MailOptions[]) => { for (const mail of mails) f.receive({ to: 'me@corp.test', ...mail }); await engine.runOnce({ force: true }); },
    operations: () => f.rows("SELECT kind, coalesce(outcome, state) FROM operations ORDER BY id"),
    requests: () => f.rows('SELECT action, actor, target_message_id FROM approval_requests ORDER BY created_at'),
    notices: () => f.rows("SELECT topic, topic_json FROM notifications WHERE topic IS NOT NULL ORDER BY id"),
    shown: () => f.notifier.delivered.map(({ body }) => body.split(' — ')[0]!),
    folder: (name: string) => f.server.mailbox(name).messages.length,
  };
}

const allowActions = (f: Awaited<ReturnType<typeof gmailHome>>) => f.services.accounts.setWritePolicy('a', 'triage_actions', {
  login: { method: 'loopback', prompt: (prompt) => { if (prompt.kind === 'url') void f.oauth.browse(prompt.url, { mailbox: f.gmail.address }); } }, confirm: async () => 'a',
});

test('the first matching rule decides about each action, and quarantine replaces the others', async (t) => {
  const f = await setup(t);
  await f.rule('first', { subject_contains: 'bill' }, { apply_label: 'Bills' });
  await f.rule('second', { from_domain: 'example.test' }, { apply_label: 'Other', archive: true });
  await f.rule('third', { subject_contains: 'spam' }, { quarantine: true });
  await f.pass({ subject: 'a bill' });
  assert.deepEqual(f.operations(), ['label done', 'archive done']);
  assert.deepEqual(f.server.mailbox('Archive').messages.map(({ flags }) => [...flags].includes('Bills')), [true]);
  await f.pass({ subject: 'spam bill' });
  assert.deepEqual(f.operations().slice(2), ['quarantine done']);
  assert.deepEqual([f.folder('Junk'), f.folder('INBOX')], [1, 0]);
  // One notice instead of the usual notification.
  assert.deepEqual(f.shown(), ['a bill', '1 message was moved to Junk (id 2)']);
  assert.equal(f.services.audit.verify().ok, true);
});

test('dangerous mail is never archived; the daemon asks once to quarantine it, and only from triage_actions on', async (t) => {
  const f = await setup(t);
  await f.rule('hide', { from_domain: 'example.test' }, { archive: true });
  await f.pass({ subject: 'bad', ...MALWARE });
  assert.deepEqual([f.operations(), f.requests()], [[], ['quarantine daemon 1']]);
  assert.deepEqual(f.shown(), ['bad', '1 request waits for your approval: mailtrix approval list']);
  await f.pass();
  assert.equal(f.requests().length, 1);
  const lower = await setup(t, { policy: 'drafts_only' });
  await lower.pass({ subject: 'bad', ...MALWARE });
  assert.deepEqual([lower.requests(), lower.shown()], [[], ['bad']]);
});

test('a failed quarantine by rule gives an alert and a request, an unclear one only the alert', async (t) => {
  const f = await setup(t);
  await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO refused' } : undefined);
  await f.pass({ subject: 'bad', ...MALWARE });
  // Tried again at first. After two minutes a tried operation has had its chance.
  assert.deepEqual([f.operations(), f.shown(), f.requests()], [['quarantine pending'], [], []]);
  f.clock.advance(LIMITS.quarantineWaitMs + 1);
  await f.pass();
  assert.deepEqual([f.operations(), f.requests()], [['quarantine failed:timeout'], ['quarantine daemon 1']]);
  assert.deepEqual(f.notices().map((row) => row.split(' ')[0]), ['quarantine_failed', 'approval_waiting']);
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'drop' } : undefined);
  f.clock.advance(LIMITS.noticeIntervalMs);
  await f.pass({ subject: 'worse', ...MALWARE });
  assert.deepEqual([f.operations()[1], f.requests().length], ['quarantine unknown', 1]);
  assert.equal(f.shown().at(-1), '1 suspicious message could not be moved to Junk (id 2)');
});

test('an account that is held back ends a waiting quarantine at the deadline, a late first attempt still counts', async (t) => {
  const f = await setup(t);
  await f.rule('danger', { subject_contains: 'bad' }, { quarantine: true });
  f.db.exec("CREATE TRIGGER hold AFTER INSERT ON operations BEGIN UPDATE account_status SET state = 'auth_failed', error_code = 'auth_failed'; END");
  await f.pass({ subject: 'bad 1' });
  assert.deepEqual(f.operations(), ['quarantine pending']);
  f.clock.advance(LIMITS.quarantineWaitMs + 1);
  await f.pass();
  assert.deepEqual(f.operations(), ['quarantine failed:auth_failed']);
  f.services.accounts.resume('a');
  f.db.exec("DROP TRIGGER hold; CREATE TRIGGER hold AFTER INSERT ON operations BEGIN UPDATE account_status SET state = 'backoff', error_code = 'rate_limited', retry_after_until = 9e12; END");
  await f.pass({ subject: 'bad 2' });
  f.db.exec("DROP TRIGGER hold; UPDATE account_status SET state = 'ok', error_code = NULL, retry_after_until = NULL");
  f.clock.advance(60 * 60 * 1000);
  await f.pass();
  assert.equal(f.operations()[1], 'quarantine done');
});

test('without a Junk folder or the policy the mail is announced as usual, and the log has the refusal', async (t) => {
  const f = await setup(t, { junk: false });
  await f.rule('danger', { subject_contains: 'bad' }, { quarantine: true, archive: true });
  await f.pass({ subject: 'bad' });
  await f.services.accounts.setWritePolicy('a', 'drafts_only');
  await f.engine.runOnce();
  await f.pass({ subject: 'bad again' });
  assert.deepEqual([f.operations(), f.shown()], [[], ['bad', 'bad again']]);
  assert.deepEqual(f.rows("SELECT outcome FROM audit_log WHERE event = 'operation.refused' ORDER BY id"), ['failed:mailbox_missing', 'failed:write_not_allowed']);
});

test('a rule without its confirmation does nothing, and disabling it ends its waiting work for good', async (t) => {
  const f = await setup(t);
  const id = await f.rule('keep', { subject_contains: 'x' }, { archive: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO later' } : undefined);
  await f.pass({ subject: 'x 1' });
  assert.deepEqual(f.operations(), ['archive pending']);
  // What a command of the previous version does.
  f.db.prepare('UPDATE rules SET enabled = 0 WHERE id = ?').run(id);
  f.db.prepare('UPDATE rules SET enabled = 1 WHERE id = ?').run(id);
  f.server.fault = () => undefined;
  f.clock.advance(60 * 60 * 1000);
  await f.pass({ subject: 'x 2' });
  assert.deepEqual([f.operations(), f.folder('Archive')], [['archive failed:write_not_allowed'], 0]);
  await f.services.rules.enableConfirmed(id, async () => 'keep');
  await f.pass({ subject: 'x 3' });
  assert.deepEqual([f.operations().slice(1), f.folder('Archive')], [['archive done'], 1]);
});

test('certain failures of a rule end after five attempts', async (t) => {
  const f = await setup(t);
  await f.rule('keep', { subject_contains: 'x' }, { archive: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO never' } : undefined);
  await f.pass({ subject: 'x' });
  for (let i = 0; i < 6; i += 1) { f.clock.advance(60 * 60 * 1000); await f.pass(); }
  assert.deepEqual(f.operations(), ['archive failed:protocol_error']);
  assert.equal(f.server.commands.filter(({ name }) => name === 'UID MOVE').length, LIMITS.operationMaxAttempts);
});

test('notices of one topic wait ten minutes and then count everything since, whatever the clock does', async (t) => {
  const f = await setup(t);
  await f.rule('danger', { subject_contains: 'bad' }, { quarantine: true });
  await f.pass({ subject: 'bad 1' });
  await f.pass(...Array.from({ length: 7 }, (_, i) => ({ subject: `bad ${i}` })));
  assert.deepEqual(f.notices(), ['quarantined {"count":1,"messages":[1]}']);
  f.clock.jump(-60 * 60 * 1000);
  await f.pass();
  assert.deepEqual(f.notices().slice(1), ['quarantined {"count":7,"messages":[8,7,6,5,4]}']);
  assert.equal(f.shown().at(-1), '7 messages were moved to Junk (newest ids 8, 7, 6, 5, 4)');
  f.clock.advance(LIMITS.noticeIntervalMs);
  await f.pass();
  assert.equal(f.notices().length, 2);
});

test('the notice about requests goes when none is open any more, and a login does not withdraw the others', async (t) => {
  const f = await setup(t);
  f.notifier.outcome = () => { throw new Error('later'); };
  await f.pass({ subject: 'bad', ...MALWARE });
  f.services.approvals.reject(f.services.approvals.list()[0]!.id);
  f.db.exec("UPDATE notifications SET state = 'pending', reason = NULL");
  f.notifier.outcome = () => 'sent';
  f.clock.advance(60_000);
  await f.pass();
  assert.deepEqual(f.rows("SELECT state, reason FROM notifications WHERE topic = 'approval_waiting'"), ['suppressed obsolete']);
  const text = formatNotification({ id: 1, key: 'k', severity: 'important', accountId: 'a', accountLabel: 'Work', createdAt: new Date(0), kind: 'topic', topic: 'quarantine_failed', count: 2, messages: [4, 3] }, 'minimal');
  assert.deepEqual([text.kind, text.body], ['system', '2 suspicious messages could not be moved to Junk (ids 4, 3)']);
});

test('the daemon syncs at once after a change', async (t) => {
  const f = await setup(t);
  await f.rule('keep', { subject_contains: 'x' }, { archive: true });
  f.receive({ to: 'me@corp.test', subject: 'x' });
  f.clock.advance(60 * 60 * 1000);
  await f.engine.start();
  for (let i = 0; i < 100 && !(f.operations()[0] === 'archive done' && f.visible().length === 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([f.operations(), f.visible(), f.folder('Archive')], [['archive done'], [], 1]);
});

test('a condition that a model could decide never lets a rule act', () => {
  assert.equal(matches({ category: 'work' }, { security: {} } as never, null), false);
});

test('a sync that was running when a rule changed the mailbox is followed by another one at once', async (t) => {
  const f = await setup(t, { mailboxes: ['INBOX', 'Work'] });
  await f.rule('keep', { subject_contains: 'x' }, { archive: true });
  f.receive({ to: 'me@corp.test', subject: 'x' });
  f.clock.advance(60 * 60 * 1000);
  const [passed, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  // The first round stores the mail and the second is the last. It has read the inbox when the mail is moved, and waits at the next mailbox.
  let rounds = 0;
  f.server.fault = ({ name, args }) => {
    if (name === 'UID MOVE') return { kind: 'wait', until: passed.promise };
    if (name !== 'EXAMINE' || !args.includes('Work') || ++rounds < 2) return undefined;
    passed.resolve();
    return { kind: 'wait', until: gate.promise };
  };
  await f.engine.start();
  await eventually(() => f.operations()[0] === 'archive done');
  assert.deepEqual(f.visible(), ['x']);
  f.server.fault = () => undefined;
  gate.resolve();
  await eventually(() => f.visible().length === 0);
});

test('a request of anybody for the quarantine that failed is the question to the user, also after it was rejected', async (t) => {
  const f = await setup(t);
  await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO refused' } : undefined);
  await f.pass({ subject: 'bad', ...MALWARE });
  const { approvalId } = f.services.mail.quarantine('1');
  f.clock.advance(LIMITS.quarantineWaitMs + 1);
  await f.pass();
  assert.deepEqual([f.operations(), f.requests()], [['quarantine failed:timeout'], ['quarantine cli 1']]);
  f.services.approvals.reject(approvalId);
  await f.pass();
  assert.deepEqual(f.requests(), ['quarantine cli 1']);
});

test('a request that ran out before the quarantine failed was no answer, so the user is asked, once for this failure', async (t) => {
  const f = await setup(t);
  await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO refused' } : undefined);
  await f.pass({ subject: 'bad', ...MALWARE });
  f.services.mail.quarantine('1');
  // The daemon was off until the request had run out.
  f.clock.advance(LIMITS.approvalLongMs + 1);
  await f.pass();
  assert.deepEqual([f.operations(), f.requests()], [['quarantine failed:timeout'], ['quarantine cli 1', 'quarantine daemon 1']]);
});

test('an open request for the place that the mail has left is not the question about where it is now', async (t) => {
  const f = await setup(t, { mailboxes: ['INBOX', 'Work'] });
  await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO refused' } : undefined);
  await f.pass({ subject: 'bad', ...MALWARE });
  const old = f.services.mail.quarantine('1');
  const inbox = f.server.mailbox('INBOX');
  inbox.moveTo(inbox.messages[0]!.uid, f.server.mailbox('Work'));
  await f.engine.runOnce({ force: true });
  f.clock.advance(LIMITS.quarantineWaitMs + 1);
  await f.pass();
  assert.deepEqual([f.operations(), f.requests()], [['quarantine failed:timeout'], ['quarantine cli 1', 'quarantine daemon 1']]);
  await f.pass();
  assert.equal(f.requests().length, 2);
  f.server.fault = () => undefined;
  const [fresh] = f.rows("SELECT id FROM approval_requests WHERE actor = 'daemon'");
  const approve = async (id: string) => (await f.services.approvals.approve(id, async ({ payloadSha256 }) => payloadSha256.slice(0, 6))).outcome;
  assert.deepEqual([await approve(old.approvalId), await approve(String(fresh)), f.folder('Junk')], ['gone', 'done', 1]);
});

test('an open request for a Junk folder that is no longer the one of the account is not the question about the new one', async (t) => {
  const f = await setup(t);
  await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
  let answer = 'NO later';
  f.server.fault = ({ name, args }) => (name === 'UID MOVE' && args.includes('Junk') ? { kind: 'reply', tagged: answer } : undefined);
  await f.pass({ subject: 'bad', ...MALWARE });
  const old = f.services.mail.quarantine('1');
  // The old folder has vanished, and the user names another one.
  answer = 'NO [TRYCREATE] no such folder';
  f.server.mailbox('Quarantine');
  await f.services.accounts.setFolder('a', 'junk', 'Quarantine');
  const requests = () => f.db.prepare('SELECT id, actor, content_json FROM approval_requests ORDER BY created_at, actor').all()
    .map((row) => ({ id: String(row['id']), actor: row['actor'], to: (JSON.parse(String(row['content_json'])) as { target: { destination: string } }).target.destination }));
  assert.deepEqual([f.operations(), requests()], [['quarantine pending'], [{ id: old.approvalId, actor: 'cli', to: 'Junk' }]]);
  f.clock.advance(60_000);
  await f.pass();
  assert.deepEqual(f.operations(), ['quarantine failed:mailbox_missing']);
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual(requests().map(({ actor, to }) => `${actor} ${to}`), ['cli Junk', 'daemon Quarantine']);
    await f.pass();
  }
  const fresh = requests().find(({ actor }) => actor === 'daemon')!;
  const { outcome } = await f.services.approvals.approve(fresh.id, async ({ payloadSha256 }) => payloadSha256.slice(0, 6));
  assert.deepEqual([outcome, f.folder('Quarantine'), f.folder('INBOX')], ['done', 1, 0]);
});

test('one decision whether a failed quarantine still needs a question, for every fate of the requests before it and after it', async (t) => {
  // Without the policy nothing is asked by itself.
  const f = await setup(t, { policy: 'drafts_only' });
  await f.pass({ subject: 'bad', ...MALWARE });
  const [FAILED, NOW] = [1_000, 2_000];
  const targetAt = (place: Place) => {
    const { target } = targetOf(f.db, { provider: 'imap' }, readWriteSettings(f.db, 'a'), readSource(f.db, 1)!, { action: 'quarantine' });
    assert.ok(target.provider === 'imap' && target.locations.length === 1);
    if (place === 'other folder') return { ...target, destination: 'Old junk' };
    return place === 'same' ? target : { ...target, locations: [{ ...target.locations[0]!, mailbox: 'Work' }] };
  };
  /** Compared with the present target: from another place, or into another Junk folder. */
  type Place = 'same' | 'other' | 'other folder';
  type Fate = 'open' | 'rejected' | OperationOutcome | 'running' | null;
  /** `expires` counts only while there is no decision. */
  const request = (place: Place, at: number, fate: Fate, expires = 9_000) => {
    const made = insertRequest(f.db, {
      id: randomUUID(), account_id: 'a', action: 'quarantine', actor: 'cli', target_message_id: 1, target_key: 'k', recipients_json: '[]', subject: null,
      content_json: JSON.stringify({ target: targetAt(place), mailboxes: ['INBOX'], warnings: [] }), created_at: at, expires_at: expires,
    });
    if (fate === 'open') return;
    if (fate === 'rejected') { rejectRequest(f.db, 'cli', made, at); return; }
    approveRequest(f.db, 'cli', made, at);
    const op = startApproved(f.db, { accountId: 'a', kind: 'quarantine', approvalId: made.id, params: null, messageId: 1, claim: 'c', claimedUntil: 9_000 }, at);
    if (fate !== 'running') endOperation(f.db, 'cli', op, fate!, at);
  };
  const refuse = (kind: string) => writeAudit(f.db, { at: 1, actor: 'daemon', event: 'request.refused', accountId: 'a', messageId: 1, outcome: 'failed:conflict', detail: { kind } });
  /** Builds the state around the failure, asks, and takes everything back. `place` is that of the failed operation. */
  const asks = (outcome: OperationOutcome, place: Place, before: () => void, after: () => void): boolean => {
    f.db.exec('BEGIN IMMEDIATE');
    try {
      const id = queueOperation(f.db, 'daemon', { accountId: 'a', kind: 'quarantine', params: { target: targetAt(place) }, rule: { id: 1, authorization: 'x' }, messageId: 1 }, 1);
      before();
      endOperation(f.db, 'daemon', getOperation(f.db, id)!, outcome, FAILED);
      after();
      const [failed, ...more] = failedQuarantines(f.db, 'a', 0);
      assert.deepEqual([failed?.id, more.length], [id, 0]);
      return needsQuestion(f.db, failed!, NOW);
    } finally { f.db.exec('ROLLBACK'); }
  };
  const nothing = () => {};
  const cases: [string, (place: Place) => [before: () => void, after: () => void], Record<'same' | 'other', boolean> & Partial<Record<Place, boolean>>][] = [
    ['no request', () => [nothing, nothing], { same: true, other: true }],
    ['open from before', (p) => [() => request(p, 500, 'open'), nothing], { same: false, other: true }],
    ['ran out before the failure', (p) => [() => request(p, 500, 'open', 800), nothing], { same: true, other: true }],
    ['from before, ran out after the failure', (p) => [() => request(p, 500, 'open', 1_500), nothing], { same: true, other: true }],
    ['open from after', (p) => [nothing, () => request(p, 1_200, 'open')], { same: false, other: true }],
    ['from after, ran out', (p) => [nothing, () => request(p, 1_200, 'open', 1_500)], { same: false, other: true }],
    ['rejected before', (p) => [() => request(p, 500, 'rejected'), nothing], { same: false, other: false }],
    ['rejected after', (p) => [nothing, () => request(p, 1_200, 'rejected')], { same: false, other: false }],
    ...(['done', 'already_done', 'unknown', 'partial', 'running'] as const).flatMap((fate): typeof cases => [
      [`approved before, ${fate}`, (p) => [() => request(p, 500, fate), nothing], { same: false, other: false }],
      [`approved after, ${fate}`, (p) => [nothing, () => request(p, 1_200, fate)], { same: false, other: false }],
    ]),
    ['approved before, failed', (p) => [() => request(p, 500, 'failed:protocol_error'), nothing], { same: true, other: true }],
    ['approved after, failed', (p) => [nothing, () => request(p, 1_200, 'failed:protocol_error')], { same: false, other: true }],
    // For the present place the server has said that the mail is not there, wherever it was to go: the next sync comes first.
    ['approved before, gone', (p) => [() => request(p, 500, 'gone'), nothing], { same: false, other: true, 'other folder': false }],
    ['approved after, gone', (p) => [nothing, () => request(p, 1_200, 'gone')], { same: false, other: true, 'other folder': false }],
    ['the question was refused', () => [nothing, () => refuse('quarantine')], { same: false, other: false }],
    ['a question from before was refused', () => [() => refuse('quarantine'), nothing], { same: true, other: true }],
    ['a draft was refused', () => [nothing, () => refuse('save_draft')], { same: true, other: true }],
    ['the mail is in no mailbox', () => [nothing, () => f.db.exec('UPDATE message_locations SET removed_at = 1')], { same: false, other: false }],
    ['no Junk folder is known, which the attempt to ask will log', () => [nothing, () => f.db.exec("UPDATE accounts SET folders_json = '{}'")], { same: true, other: true }],
  ];
  for (const [name, state, expected] of cases) for (const place of ['same', 'other', 'other folder'] as const) {
    const [before, after] = state(place);
    // Another folder is as good as another place, unless the case says otherwise.
    const needed = expected[place] ?? expected.other;
    assert.equal(asks('failed:timeout', 'same', before, after), needed, `${name}, ${place}`);
    // It was not there, but a sync has found it elsewhere since.
    assert.equal(asks('gone', 'other', before, after), needed, `${name}, ${place}, gone from another place`);
    if (name.startsWith('no Junk')) continue;
    for (const from of ['same', 'other folder'] as const) assert.equal(asks('gone', from, before, after), false, `${name}, ${place}, gone from the present place, ${from}`);
  }
});

test('mail that was moved before its quarantine is asked about once, where the next sync finds it', async (t) => {
  /** The mail goes to Work when the quarantine opens the inbox. */
  const arrange = async (t: TestContext) => {
    const f = await setup(t, { mailboxes: ['INBOX', 'Work'] });
    await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
    const inbox = f.server.mailbox('INBOX');
    f.server.fault = ({ name }) => { if (name === 'SELECT' && inbox.messages.length > 0) inbox.moveTo(inbox.messages[0]!.uid, f.server.mailbox('Work')); return undefined; };
    const asked = () => f.db.prepare('SELECT id, content_json FROM approval_requests').all().map((row) => ({ id: String(row['id']), places: (JSON.parse(String(row['content_json'])) as { target: { locations: { mailbox: string }[] } }).target.locations.map(({ mailbox }) => mailbox) }));
    /** Nothing may be written, or the daemon would wake itself up again and again. */
    const actReadOnly = () => new ActionWorker({ db: f.db, clock: f.clock, writer: { run: () => assert.fail('nothing is to be stored') } } as unknown as ActionContext, getAccount(f.db, 'a')!, () => false).run(new AbortController().signal, new AbortController().signal);
    return { ...f, asked, actReadOnly };
  };
  await t.test('sync --once', async (t) => {
    const f = await arrange(t);
    await f.pass({ subject: 'bad', ...MALWARE });
    assert.deepEqual([f.operations(), f.asked()], [['quarantine gone'], []]);
    assert.equal(await f.actReadOnly(), false);
    await f.pass();
    assert.deepEqual(f.asked().map(({ places }) => places), [['Work']]);
    assert.equal(await f.actReadOnly(), false);
    await f.pass();
    assert.equal(f.asked().length, 1);
    const { outcome } = await f.services.approvals.approve(f.asked()[0]!.id, async ({ payloadSha256 }) => payloadSha256.slice(0, 6));
    assert.deepEqual([outcome, f.folder('Junk'), f.folder('Work')], ['done', 1, 0]);
  });
  await t.test('not in the middle of a sync, when it is stored at both places', async (t) => {
    const f = await arrange(t);
    await f.pass({ subject: 'bad', ...MALWARE });
    // The old place is taken away in a second look at the inbox, after every mailbox was loaded.
    const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let looks = 0;
    f.server.fault = ({ name, args }) => {
      if (name !== 'EXAMINE' || !args.includes('INBOX') || ++looks !== 2) return undefined;
      reached.resolve();
      return { kind: 'wait', until: gate.promise };
    };
    f.clock.advance(60 * 60 * 1000);
    await f.engine.start();
    await reached.promise;
    assert.equal(f.rows('SELECT count(*) FROM message_locations WHERE removed_at IS NULL')[0], '2');
    for (let i = 0; i < 3; i += 1) { await f.clock.advance(5_000); await new Promise((resolve) => setTimeout(resolve, 50)); }
    assert.deepEqual(f.asked(), []);
    gate.resolve();
    await eventually(() => f.asked().length > 0);
    assert.deepEqual(f.asked().map(({ places }) => places), [['Work']]);
  });
  await t.test('the daemon syncs at once, and only once', async (t) => {
    const f = await arrange(t);
    f.receive({ to: 'me@corp.test', subject: 'bad', ...MALWARE });
    f.clock.advance(60 * 60 * 1000);
    await f.engine.start();
    // No time passes: the end of the operation asks for the sync, and the end of the sync for the question.
    await eventually(() => f.asked().length > 0);
    assert.deepEqual(f.asked().map(({ places }) => places), [['Work']]);
    const reads = f.server.commands.filter(({ name }) => name === 'EXAMINE').length;
    for (let i = 0; i < 3; i += 1) { await f.clock.advance(5_000); await new Promise((resolve) => setTimeout(resolve, 50)); }
    assert.deepEqual([f.asked().length, f.server.commands.filter(({ name }) => name === 'EXAMINE').length], [1, reads]);
  });
});

test('Gmail: a label that the user adds in the inbox is no reason to ask about the quarantine again', async (t) => {
  const f = await gmailHome(t, ['INBOX', 'Work']);
  const work = f.gmail.createLabel('Work');
  await allowActions(f);
  const engine = await f.engine();
  await engine.runOnce({ force: true });
  const message = f.gmail.deliver(mail({ subject: 'bad', ...MALWARE }));
  await engine.runOnce({ force: true });
  const requests = () => f.rows('SELECT actor, target_message_id FROM approval_requests');
  assert.deepEqual(requests(), ['daemon 1']);
  immediate(f.db, () => {
    const target = { provider: 'gmail', id: message.id, places: ['INBOX'], inbox: true };
    const id = queueOperation(f.db, 'daemon', { accountId: 'a', kind: 'quarantine', params: { target }, rule: { id: 1, authorization: 'x' }, messageId: 1 }, f.clock.now().getTime());
    endOperation(f.db, 'daemon', getOperation(f.db, id)!, 'failed:timeout', f.clock.now().getTime() + 1);
  });
  f.gmail.addLabels(message.id, work);
  await engine.runOnce({ force: true });
  assert.deepEqual([requests(), f.rows('SELECT count(*) FROM message_locations WHERE removed_at IS NULL')], [['daemon 1'], ['2']]);
});

test('an archive waits for the label of the same mail that is tried again', async (t) => {
  const nextDue = (f: { db: ActionContext['db']; clock: ActionContext['clock'] }) => new ActionWorker({ db: f.db, clock: f.clock } as ActionContext, getAccount(f.db, 'a')!, () => false).nextDue();
  const retryAt = (f: { rows: (sql: string) => string[] }) => Number(f.rows("SELECT not_before FROM operations WHERE kind = 'label'")[0]);

  await t.test('IMAP', async (t) => {
    const f = await setup(t);
    await f.rule('keep', { subject_contains: 'x' }, { apply_label: 'Keep', archive: true });
    let refusals = 1;
    f.server.fault = ({ name }) => (name === 'UID STORE' && refusals-- > 0 ? { kind: 'reply', tagged: 'NO later' } : undefined);
    await f.pass({ subject: 'x' });
    assert.deepEqual([f.operations(), f.folder('Archive')], [['label pending', 'archive pending'], 0]);
    assert.ok(retryAt(f) > f.clock.now().getTime());
    assert.equal(nextDue(f), retryAt(f));
    await f.clock.advance(retryAt(f) - f.clock.now().getTime());
    await f.pass();
    assert.deepEqual([f.operations(), nextDue(f)], [['label done', 'archive done'], null]);
    assert.deepEqual(f.server.mailbox('Archive').messages.map(({ flags }) => flags.has('Keep')), [true]);

    // It runs in the pass in which the label has failed for good, and an open label of other mail does not hold it back.
    f.server.fault = ({ name }) => (name === 'UID STORE' ? { kind: 'reply', tagged: 'NO never' } : undefined);
    await f.pass({ subject: 'x' });
    for (let i = 1; i < LIMITS.operationMaxAttempts; i += 1) {
      assert.deepEqual(f.operations().slice(2), ['label pending', 'archive pending']);
      await f.clock.advance(60 * 60 * 1000);
      await f.pass();
    }
    assert.deepEqual(f.operations().slice(2), ['label failed:protocol_error', 'archive done']);
    f.db.exec("INSERT INTO operations (account_id, kind, rule_id, rule_authorization, message_id, state, not_before, created_at) SELECT account_id, kind, rule_id, rule_authorization, message_id, 'pending', CASE kind WHEN 'label' THEN 9e12 END, 1 FROM operations WHERE (kind, message_id) IN (('label', 1), ('archive', 2))");
    assert.deepEqual(pendingOperations(f.db, 'a').map(({ kind, messageId }) => `${kind} ${messageId}`), ['label 1', 'archive 2']);
  });

  await t.test('Gmail', async (t) => {
    const f = await gmailHome(t);
    const later = f.gmail.createLabel('Later');
    await allowActions(f);
    const engine = await f.engine();
    await engine.runOnce({ force: true });
    await f.services.rules.addConfirmed({ name: 'keep', match: { subject_contains: 'x' }, action: { apply_label: 'Later', archive: true } }, async () => 'keep');
    let refusals = 1;
    f.gmail.host.intercept = ({ method }) => (method === 'POST' && refusals-- > 0 ? { status: 429, json: {} } : undefined);
    const message = f.gmail.deliver(mail({ subject: 'x' }));
    const operations = () => f.rows('SELECT kind, coalesce(outcome, state) FROM operations ORDER BY id');
    await engine.runOnce({ force: true });
    assert.deepEqual([operations(), nextDue(f)], [['label pending', 'archive pending'], retryAt(f)]);
    await f.clock.advance(retryAt(f) - f.clock.now().getTime());
    await engine.runOnce({ force: true });
    assert.deepEqual([operations(), message.labels.has(later), message.labels.has('INBOX')], [['label done', 'archive done'], true, false]);
  });
});

test('an operation of a rule that died in its last attempt does not keep a new one from being made', async (t) => {
  const f = await setup(t);
  await f.rule('keep', { subject_contains: 'x' }, { archive: true });
  f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO later' } : undefined);
  await f.pass({ subject: 'x' });
  const claimed = f.db.prepare("UPDATE operations SET state = 'running', claim = 'c', claimed_until = 1, attempts = ?");
  const act = () => immediate(f.db, () => actOnMail(f.db, 1, loadRulebook(f.db).rules, f.clock.now().getTime()));
  claimed.run(LIMITS.operationMaxAttempts - 1);
  act();
  assert.deepEqual(f.operations(), ['archive pending']);
  claimed.run(LIMITS.operationMaxAttempts);
  act();
  assert.deepEqual(f.operations(), ['archive failed:timeout', 'archive pending']);
});

test('what time alone makes due is found by the daemon at its time', async (t) => {
  type Home = Awaited<ReturnType<typeof setup>>;
  const cases: [string, (f: Home, at: number) => void, (f: Home) => string[], [string, string]][] = [
    ['a claim', (f, at) => { f.db.prepare(`INSERT INTO operations (account_id, kind, rule_id, rule_authorization, message_id, params_json, state, attempts, claim, claimed_until, created_at)
      VALUES ('a', 'archive', 1, 'x', 1, '{}', 'running', ?, 'c', ?, 1)`).run(LIMITS.operationMaxAttempts, at); }, (f) => f.operations().slice(-1), ['archive running', 'archive failed:timeout']],
    ['a claim of a draft', (f, at) => immediate(f.db, () => {
      const draft = prepareDraft(f.db, 'mcp', { accountId: 'a', kind: 'reply', messageId: '1', intent: 'say yes' });
      insertDraft(f.db, draft, 1);
      claimDraft(f.db, draft.id, 'c', at);
    }), (f) => f.rows('SELECT state FROM drafts'), ['generating', 'ready']],
    ['a hold', (f, at) => f.db.exec(`UPDATE operations SET not_before = NULL; UPDATE account_status SET state = 'backoff', error_code = 'rate_limited', next_attempt_at = 9e12, retry_after_until = ${at}`), (f) => f.operations(), ['archive pending', 'archive done']],
    ['a pause between notices', (f, at) => {
      f.db.prepare("INSERT INTO notice_cursors (account_id, topic, upto, at) VALUES ('a', 'approval_waiting', 0, ?)").run(at - LIMITS.noticeIntervalMs);
      f.services.mail.label('1', 'later');
    }, (f) => f.notices().map((row) => row.split(' ')[0]!), ['', 'approval_waiting']],
  ];
  await Promise.all(cases.map(([name, arrange, seen, [before, after]]) => t.test(name, async (t) => {
    const f = await setup(t);
    await f.rule('keep', { subject_contains: 'x' }, { archive: true });
    f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO later' } : undefined);
    await f.pass({ subject: name === 'a hold' ? 'x' : 'y' });
    f.server.fault = () => undefined;
    await f.engine.start();
    const at = f.clock.now().getTime() + 100_000;
    // The next sync, which writes to the database, is due later than that.
    arrange(f, at);
    for (let i = 0; i < 19; i += 1) await f.clock.advance(5_000);
    await f.clock.advance(4_999);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(seen(f).join(), before);
    await f.clock.advance(1);
    await eventually(() => seen(f).join() === after);
  })));
});

test('the next time to look is never one that has passed without a look, whatever the clock does', async (t) => {
  const f = await setup(t);
  const writer = new Writer(f.db, () => {});
  const now = () => f.clock.now().getTime();
  const notices = new NoticeSearch(f.db, writer, { id: 'a', generation: String(f.rows('SELECT generation FROM accounts')[0]) }, now);
  await notices.run();
  assert.equal(notices.nextDue(), null);
  await f.pass({ subject: 'y' });
  f.services.mail.label('1', 'later');
  await notices.run();
  const end = now() + LIMITS.noticeIntervalMs;
  assert.equal(notices.nextDue(), end);
  f.clock.advance(LIMITS.noticeIntervalMs - 1);
  await notices.run();
  f.clock.advance(1);
  assert.equal(notices.nextDue(), end, 'it ended after the search that met it');
  await notices.run();
  assert.equal(notices.nextDue(), null);
  f.clock.jump(-LIMITS.noticeIntervalMs * 3);
  await notices.run();
  assert.equal(notices.nextDue(), null, 'a pause of the future has ended');

  await f.rule('keep', { subject_contains: 'x' }, { archive: true });
  f.db.exec("CREATE TRIGGER hold AFTER INSERT ON operations BEGIN UPDATE account_status SET state = 'auth_failed', error_code = 'auth_failed'; END");
  await f.pass({ subject: 'x 1' }, { subject: 'x 2' });
  const context = {
    home: f.home, db: f.db, writer, clock: f.clock, random: () => 0.5, vitals: new Vitals(), reach: async () => {}, actionTimings: { operationMs: 1_000, quarantineMs: 1_000 },
    writers: { connect: () => ({ archive: async () => { throw new MailtrixError('rate_limited', 'later', { retryAfterMs: 3_600_000 }); }, close: async () => {} }) },
  } as unknown as ActionContext;
  const actions = new ActionWorker(context, getAccount(f.db, 'a')!, () => false);
  const run = () => actions.run(new AbortController().signal, new AbortController().signal);
  await run();
  assert.equal(actions.nextDue(), null, 'only the user can end this');
  f.db.exec("UPDATE account_status SET state = 'ok', error_code = NULL");
  await run();
  // The service asked the first one to wait, so the second one, which could be tried at once, waits too.
  assert.deepEqual(f.rows('SELECT attempts, not_before IS NULL FROM operations ORDER BY id'), ['1 0', '0 1']);
  f.db.exec('UPDATE operations SET not_before = NULL WHERE attempts = 1');
  assert.equal(actions.nextDue(), now() + 3_600_000);
  f.db.exec("UPDATE operations SET state = 'running', claim = 'c', claimed_until = 1e15");
  assert.equal(actions.nextDue(), now() + LIMITS.operationClaimMs, 'no timer is longer than a claim');
});
