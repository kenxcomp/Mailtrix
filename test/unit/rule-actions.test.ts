import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ActionWorker, type ActionContext } from '../../src/app/action-worker.ts';
import { prepareDraft } from '../../src/app/drafts.ts';
import { actOnMail } from '../../src/app/rule-actions.ts';
import { Vitals } from '../../src/app/vitals.ts';
import type { RuleAction, RuleMatch } from '../../src/domain/contracts/schemas.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { WritePolicy } from '../../src/domain/contracts/writes.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import { formatNotification } from '../../src/notify/format.ts';
import { getAccount } from '../../src/storage/accounts.ts';
import { writeAudit } from '../../src/storage/audit.ts';
import { claimDraft, insertDraft } from '../../src/storage/drafts.ts';
import { NoticeSearch } from '../../src/storage/notices.ts';
import { failedQuarantines } from '../../src/storage/operations.ts';
import { loadRulebook } from '../../src/storage/rulebook.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { Writer } from '../../src/storage/writer.ts';
import { matches } from '../../src/triage/rule-engine.ts';
import type { MailOptions } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { imapHome } from './support.ts';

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
  assert.deepEqual(failedQuarantines(f.db, 'a', 0), [], 'whether the new one is open or has run out');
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

test('only a refused question about the quarantine ends the asking, not a refused draft for the same mail', async (t) => {
  for (const [kind, asked] of [['save_draft', ['quarantine daemon 1']], ['quarantine', []]] as const) {
    await t.test(kind, async (t) => {
      const f = await setup(t);
      await f.rule('danger', { min_security_level: 'high' }, { quarantine: true });
      f.server.fault = ({ name }) => (name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO refused' } : undefined);
      await f.pass({ subject: 'bad', ...MALWARE });
      writeAudit(f.db, { at: 1, actor: 'daemon', event: 'request.refused', accountId: 'a', messageId: 1, outcome: 'failed:conflict', detail: { kind } });
      f.clock.advance(LIMITS.quarantineWaitMs + 1);
      await f.pass();
      assert.deepEqual([f.operations(), f.requests()], [['quarantine failed:timeout'], asked]);
    });
  }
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
    db: f.db, writer, clock: f.clock, random: () => 0.5, vitals: new Vitals(), reach: async () => {}, actionTimings: { operationMs: 1_000, quarantineMs: 1_000 },
    writers: { connect: () => ({ archive: async () => { throw new MailtrixError('rate_limited', 'later', { retryAfterMs: 3_600_000 }); }, close: async () => {} }) },
  } as unknown as ActionContext;
  const actions = new ActionWorker(context, getAccount(f.db, 'a')!);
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
