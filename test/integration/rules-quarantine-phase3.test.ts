import assert from 'node:assert/strict';
import test from 'node:test';
import type { RuleAction, RuleMatch } from '../../src/domain/contracts/schemas.ts';
import type { SecurityAnalyzer } from '../../src/domain/ports.ts';
import { createEngine } from '../../src/app/engine.ts';
import { bounded, sql, writeRig } from './write-harness.ts';

const high: SecurityAnalyzer = { analyze: () => ({ level: 'high', codes: [], threat: 'phishing', verifiedAuthentication: [] }) };

function add(r: Awaited<ReturnType<typeof writeRig>>, name: string, action: RuleAction, match: RuleMatch = { subject_contains: name }) {
  return r.services.rules.addConfirmed({ name, match, action }, async () => name);
}

test('ORG-01 matching live rules choose the first label and let quarantine supersede other moves', bounded, async (t) => {
  const r = await writeRig(t);
  const older = await r.receive({ subject: 'file separately earlier' });
  await r.policy('triage_actions');
  await add(r, 'first', { apply_label: 'First', archive: true }, { subject_contains: 'file separately' });
  const second = await add(r, 'second', { apply_label: 'Second' }, { subject_contains: 'file separately' });
  await add(r, 'quarantine', { quarantine: true }, { subject_contains: 'junk only' });
  const filed = await r.receive({ subject: 'file separately' });
  assert.ok(r.server.inbox.messages.includes(older.remote));
  assert.ok(!r.server.inbox.messages.includes(filed.remote));
  const archived = r.server.mailbox(r.folders.archive).messages;
  assert.equal(archived.length, 1);
  assert.ok(archived[0]?.flags.has('First'));
  assert.ok(!archived[0]?.flags.has('Second'));
  const junk = await r.receive({ subject: 'file separately, junk only' });
  assert.ok(!r.server.inbox.messages.includes(junk.remote));
  assert.equal(r.server.mailbox(r.folders.junk).messages.length, 1);
  assert.equal(archived.length, 1);
  assert.deepEqual(r.rows("SELECT kind FROM operations WHERE message_id=? ORDER BY kind", Number(junk.id)), [{ kind: 'quarantine' }]);
  r.services.rules.setEnabled(second, false);
  await r.services.rules.enableConfirmed(second, async () => 'second');
  await r.run();
  assert.equal(archived.length, 1);
  assert.equal(r.server.mailbox(r.folders.junk).messages.length, 1);
});

test('ORG-02 rule actions cannot send or use model-dependent conditions and high-risk mail stays visible', bounded, async (t) => {
  const r = await writeRig(t, { engine: { analyzer: high } });
  for (const field of ['send', 'forward', 'delete']) {
    await assert.rejects(add(r, field, { [field]: true } as RuleAction), { code: 'invalid_input' });
  }
  for (const match of [{ category: 'work' }, { min_thread_severity: 'important' }] as const) {
    await assert.rejects(add(r, 'dependent', { archive: true }, match), { code: 'invalid_input' });
  }
  assert.throws(() => r.services.rules.add({ name: 'no terminal', match: { subject_contains: 'archive' }, action: { archive: true } }), { code: 'invalid_input' });
  await r.policy('triage_actions');
  const rule = await add(r, 'archive', { archive: true });
  r.services.rules.setEnabled(rule, false);
  assert.throws(() => r.services.rules.setEnabled(rule, true), { code: 'invalid_input' });
  await r.services.rules.enableConfirmed(rule, async () => 'archive');
  const source = await r.receive({ subject: 'archive high-risk mail' });
  assert.ok(r.server.inbox.messages.includes(source.remote));
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 0);
});

test('ORG-03 label, archive and quarantine require a decision without a rule', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  const label = await r.receive({ subject: 'Label this' });
  const archive = await r.receive({ subject: 'Archive this' });
  const quarantine = await r.receive({ subject: 'Quarantine this' });
  const request = [r.services.mail.label(label.id, 'Later'), r.services.mail.archive(archive.id), r.services.mail.quarantine(quarantine.id)];
  await r.run();
  assert.deepEqual(r.changes(), []);
  assert.equal(r.services.approvals.list().length, 3);
  for (const { approvalId } of request) assert.equal((await r.approve(approvalId)).state, 'done');
  assert.ok(label.remote.flags.has('Later'));
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
  assert.equal(r.server.mailbox(r.folders.junk).messages.length, 1);
});

test('ORG-04 a certain move refusal backs off while a lost answer after MOVE is final', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  await add(r, 'Archive', { archive: true });
  r.server.fault = ({ name }) => name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO try later' } : undefined;
  const first = await r.receive({ subject: 'Archive after refusal' });
  const moves = () => r.changes().filter(({ name }) => name === 'UID MOVE');
  assert.equal(moves().length, 1);
  const [pending] = r.rows("SELECT state, not_before FROM operations WHERE message_id=?", Number(first.id));
  assert.equal(pending?.state, 'pending');
  assert.ok(Number(pending?.not_before) > r.clock.now().getTime());
  await r.run();
  assert.equal(moves().length, 1);
  await r.clock.advance(Number(pending?.not_before) - r.clock.now().getTime() + 1);
  r.server.fault = ({ name }) => name === 'UID MOVE' ? { kind: 'broken', effect: true, then: 'close' } : undefined;
  await r.run();
  assert.equal(moves().length, 2);
  assert.deepEqual(r.rows("SELECT state FROM operations WHERE message_id=?", Number(first.id)), [{ state: 'unknown' }]);
  await r.clock.advance(60 * 60_000);
  await r.run();
  assert.equal(moves().length, 2);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
});

test('QUAR-01 malicious attachments propose quarantine, or trigger a rule and system notice', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  const executable = { name: 'payload.exe', type: 'application/octet-stream' };
  const proposed = await r.receive({ subject: 'Suspicious attachment', attachments: [executable] });
  const pending = r.services.approvals.list().find(({ messageId }) => messageId === proposed.id);
  assert.equal(pending?.action, 'quarantine');
  assert.equal(pending?.actor, 'daemon');
  assert.deepEqual(r.changes(), []);
  assert.equal((await r.approve(pending!.id)).state, 'done');
  await r.run();
  await r.clock.advance(600_001);
  await add(r, 'Move threat', { quarantine: true });
  const moved = await r.receive({ subject: 'Move threat with attachment', attachments: [executable] });
  assert.ok(!r.server.inbox.messages.includes(moved.remote));
  assert.equal(r.server.mailbox(r.folders.junk).messages.length, 2);
  assert.ok(!r.services.approvals.list().some(({ messageId }) => messageId === moved.id));
  assert.deepEqual(r.rows("SELECT id FROM notifications WHERE kind='message' AND message_id=?", Number(moved.id)), []);
  assert.equal(r.rows("SELECT id FROM notifications WHERE topic='quarantined'").length, 2);
});

test('QUAR-01 unclear quarantine produces an alert without a new approval request', bounded, async (t) => {
  const r = await writeRig(t, { engine: { analyzer: high } });
  await r.policy('triage_actions');
  await add(r, 'Quarantine me', { quarantine: true });
  r.server.fault = ({ name }) => name === 'UID MOVE' ? { kind: 'broken', effect: true, then: 'close' } : undefined;
  const source = await r.receive({ subject: 'Quarantine me' });
  assert.ok(!r.services.approvals.list().some(({ messageId }) => messageId === source.id));
  assert.equal(r.rows("SELECT id FROM notifications WHERE topic='quarantine_failed'").length, 1);
  assert.equal(r.server.mailbox(r.folders.junk).messages.length, 1);
});

test('QUAR-02 analyzer signals still notify without a proposal under low policies and respect the proposal cap', bounded, async (t) => {
  const r = await writeRig(t, { engine: { analyzer: high } });
  for (const policy of ['read_only', 'drafts_only', 'triage_actions'] as const) {
    if (policy !== 'read_only') await r.policy(policy);
    const message = await r.receive({ subject: `Analyzer ${policy}` });
    assert.ok(r.rows("SELECT id FROM notifications WHERE message_id=? AND kind='message'", Number(message.id)).length > 0);
    assert.equal(r.services.approvals.list().length, policy === 'triage_actions' ? 1 : 0);
    assert.deepEqual(r.changes(), []);
  }
  for (let index = 0; index < 20; index += 1) await r.receive({ subject: `Threat ${index}` });
  assert.equal(r.services.approvals.list().length, 20);
  assert.ok(r.services.approvals.list().every(({ actor, action }) => actor === 'daemon' && action === 'quarantine'));
  assert.deepEqual(r.changes(), []);
});

test('NOTE-05 approval notices coalesce by topic and never carry the mail body', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  const source = await r.receive({ text: 'MAILTRIX_BODY_NOTICE_CANARY' });
  r.services.mail.label(source.id, 'First');
  await r.run();
  const notices = () => r.rows("SELECT topic_json FROM notifications WHERE topic='approval_waiting' ORDER BY id");
  assert.equal(notices().length, 1);
  r.services.mail.label(source.id, 'Second');
  r.services.mail.label(source.id, 'Third');
  await r.run();
  assert.equal(notices().length, 1);
  await r.clock.advance(600_001);
  await r.run();
  assert.equal(notices().length, 2);
  const delivered = JSON.stringify(r.notifier.delivered.filter(({ kind }) => kind === 'system'));
  assert.match(delivered, /2 requests wait for your approval: mailtrix approval list/);
  assert.doesNotMatch(delivered, /MAILTRIX_BODY_NOTICE_CANARY/);
  await r.run();
  assert.equal(notices().length, 2);
});

test('QUAR-01 a delayed success yields one quarantine notice rather than a premature failure', bounded, async (t) => {
  const r = await writeRig(t, { engine: { analyzer: high } });
  await r.policy('triage_actions');
  const rule = await add(r, 'Slow move', { quarantine: true });
  const arrived = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  t.after(() => answer.resolve());
  r.server.fault = ({ name }) => {
    if (name !== 'UID MOVE') return undefined;
    arrived.resolve();
    return { kind: 'wait', until: answer.promise };
  };
  const pending = r.receive({ subject: 'Slow move' });
  await Promise.race([arrived.promise, pending.then(() => assert.fail('quarantine never reached MOVE'))]);
  await r.clock.advance(120_001);
  assert.deepEqual(r.rows("SELECT id FROM notifications WHERE topic LIKE 'quarantine%'"), []);
  answer.resolve();
  await pending;
  assert.deepEqual(r.rows("SELECT topic FROM notifications WHERE topic LIKE 'quarantine%'"), [{ topic: 'quarantined' }]);
  assert.equal(r.server.mailbox(r.folders.junk).messages.length, 1);
  r.services.rules.remove(rule);
  const later = await r.receive({ subject: 'Slow move but rule removed' });
  assert.ok(r.server.inbox.messages.includes(later.remote));
  assert.equal(r.services.approvals.list().find(({ messageId }) => messageId === later.id)?.action, 'quarantine');
});

test('QUAR-01 missing Junk preserves the usual notice and refuses the rule operation', bounded, async (t) => {
  const r = await writeRig(t, { engine: { analyzer: high } });
  r.server.mailbox(r.folders.junk).specialUse = null;
  await r.policy('triage_actions');
  await add(r, 'Quarantine', { quarantine: true });
  const source = await r.receive({ subject: 'Quarantine without a destination' });
  assert.ok(r.server.inbox.messages.includes(source.remote));
  assert.deepEqual(r.changes(), []);
  assert.ok(r.rows("SELECT id FROM notifications WHERE kind='message' AND message_id=?", Number(source.id)).length > 0);
  assert.ok(r.rows("SELECT id FROM audit_log WHERE event='operation.refused' AND message_id=?", Number(source.id)).length > 0);
});

test('ORG-01 an acting rule removed during preparation cannot mutate the mailbox or revive on re-add', bounded, async (t) => {
  let remove: (() => void) | undefined;
  const r = await writeRig(t, { engine: { checkpoint: (name) => {
    if (name === 'operation.before_dispatch') remove?.();
  } } });
  await r.policy('triage_actions');
  const rule = await add(r, 'Rule archive', { archive: true });
  remove = () => r.services.rules.remove(rule);
  const source = await r.receive({ subject: 'Rule archive this' });
  assert.ok(r.server.inbox.messages.includes(source.remote));
  assert.deepEqual(r.changes(), []);
  await add(r, 'Rule archive', { archive: true });
  remove = undefined;
  await r.run();
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(r.rows("SELECT state FROM operations WHERE message_id=?", Number(source.id)), [{ state: 'failed' }]);
});

test('QUAR-01 after restart an overdue first attempt runs unless held back, and terminal failures propose quarantine', bounded, async (t) => {
  for (const mode of ['late first attempt', 'held back', 'certain failure'] as const) {
    await t.test(mode, bounded, async (sub) => {
      const crash = new Error('Daemon stopped after persisting triage');
      let stop = false;
      const r = await writeRig(sub, { engine: { analyzer: high, checkpoint: (point) => {
        if (stop && point === 'triage.after_commit') throw crash;
      } } });
      await r.policy('triage_actions');
      await add(r, 'Deferred quarantine', { quarantine: true });
      stop = true;
      await assert.rejects(r.receive({ subject: 'Deferred quarantine' }), (error) => error === crash);
      await r.engine.stop();
      const queued = r.rows("SELECT message_id, state, attempts FROM operations WHERE kind='quarantine'");
      assert.equal(queued.length, 1);
      assert.equal(queued[0]?.state, 'pending');
      assert.equal(queued[0]?.attempts, 0);
      assert.deepEqual(r.changes(), []);
      if (mode === 'held back') {
        using db = sql(r.home);
        db.prepare("UPDATE account_status SET state='auth_failed',error_code='auth_failed' WHERE account_id=?").run(r.account.id);
      } else if (mode === 'certain failure') {
        r.server.fault = ({ name }) => name === 'UID MOVE' ? { kind: 'reply', tagged: 'NO refused' } : undefined;
      }
      await r.clock.advance(119_999);
      assert.deepEqual(r.rows("SELECT topic FROM notifications WHERE topic LIKE 'quarantine%'"), []);
      await r.clock.advance(2);
      const recovery = await createEngine({
        home: r.home, clock: r.clock, credentials: r.credentials, kenotexDir: r.kenotexDir, notifier: r.notifier, analyzer: high,
      });
      sub.after(() => recovery.stop());
      await recovery.runOnce({ force: true });
      if (mode === 'certain failure') {
        await r.clock.advance(120_001);
        await recovery.runOnce({ force: true });
      }
      const ok = mode === 'late first attempt';
      assert.deepEqual(r.rows("SELECT topic FROM notifications WHERE topic LIKE 'quarantine%'"),
        [{ topic: ok ? 'quarantined' : 'quarantine_failed' }]);
      assert.equal(r.changes().filter(({ name }) => name === 'UID MOVE').length, mode === 'held back' ? 0 : 1);
      assert.equal(r.server.mailbox(r.folders.junk).messages.length, Number(ok));
      const proposals = r.services.approvals.list().filter(({ action }) => action === 'quarantine');
      assert.equal(proposals.length, ok ? 0 : 1);
      if (!ok) assert.equal(proposals[0]?.messageId, String(queued[0]?.message_id));
    });
  }
});

test('NOTE-05 different notice topics keep independent counts and clocks', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  const seed = await r.receive({ subject: 'NOTICE TOPIC SOURCE', text: 'PRIVATE_NOTICE_DATA' });
  const base = r.notifier.delivered.length;
  const quarantine = r.services.mail.quarantine(seed.id);
  const label = r.services.mail.label(seed.id, 'Keep pending');
  assert.equal((await r.approve(quarantine.approvalId)).state, 'done');
  await r.run();
  const rows = () => r.rows("SELECT topic FROM notifications WHERE topic IS NOT NULL ORDER BY topic");
  assert.deepEqual(rows(), [{ topic: 'approval_waiting' }, { topic: 'quarantined' }]);
  const system = r.notifier.delivered.slice(base).filter(({ kind }) => kind === 'system');
  assert.equal(system.length, 2);
  assert.ok(system.some(({ body }) => /moved to Junk/i.test(body)));
  assert.ok(system.some(({ body }) => /1 request/i.test(body) && body.includes('mailtrix approval list')));
  assert.ok(system.every(({ title, body }) => !/NOTICE TOPIC SOURCE|PRIVATE_NOTICE_DATA/.test(title + body)));
  assert.equal(r.services.approvals.show(label.approvalId).state, 'pending');
  await r.clock.advance(599_999);
  await r.run();
  assert.deepEqual(rows(), [{ topic: 'approval_waiting' }, { topic: 'quarantined' }]);
});

test('QUAR-01 the default analyzer proposes quarantine for a high-risk phishing message', bounded, async (t) => {
  const r = await writeRig(t);
  await r.policy('triage_actions');
  const source = await r.receive({
    subject: 'Authentication failure and mismatched link',
    html: '<a href="https://other.example.net">good.example.test</a>',
    headers: ['Authentication-Results: foreign.example.test; dmarc=fail'],
  });
  const stored = r.rows('SELECT security_json FROM messages WHERE id=?', Number(source.id))[0];
  const security = JSON.parse(String(stored?.security_json));
  assert.equal(security.level, 'high');
  assert.ok(security.codes.includes('auth_fail'));
  assert.ok(security.codes.includes('link_mismatch'));
  const requests = r.services.approvals.list().filter(({ messageId }) => messageId === source.id);
  assert.deepEqual(requests.map(({ action, actor }) => [action, actor]), [['quarantine', 'daemon']]);
  assert.deepEqual(r.changes(), []);
});
