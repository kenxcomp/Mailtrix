import assert from 'node:assert/strict';
import { syncOnce } from '../../src/daemon/run.ts';
import { randomUUID } from 'node:crypto';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import test from 'node:test';
import { createServices, type ServiceCheckpoint } from '../../src/app/services.ts';
import { bounded, code, day, outgoing, sql, writeRig } from './write-harness.ts';
import { isolatedEnv, writeMcp } from './write-mcp-harness.ts';
import { join } from 'node:path';
import { cliTerminal } from '../support/terminal.ts';
import { NOT_MACOS, eventually, runCli, tempDir, tempKeychain } from '../support/system.ts';

async function ready(t: Parameters<typeof writeRig>[0], checkpoint?: (name: ServiceCheckpoint) => void | Promise<void>, startMs?: number) {
  const r = await writeRig(t, { services: checkpoint ? { checkpoint } : {}, ...(startMs === undefined ? {} : { startMs }) });
  const message = await r.receive();
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const draft = await r.services.drafts.create(outgoing);
  const request = r.services.drafts.send(draft.id);
  return { ...r, draft, request, message, delivery: smtp };
}

test('APPR-01 send, forward and delete requests survive a cycle and restart without acting', bounded, async (t) => {
  const r = await ready(t);
  const api = await writeMcp(t, r.home);
  const forward = await api.call('create_draft', {
    account_id: r.account.id, kind: 'forward', message_id: r.message.id, to: outgoing.to,
  });
  await api.call('send_draft', { draft_id: forward.id });
  await api.call('delete_email', { message_id: r.message.id, permanent: true });
  await r.run();
  const second = createServices({ home: r.home, clock: r.clock, credentials: r.credentials, kenotexDir: r.kenotexDir });
  t.after(() => second.close());
  assert.deepEqual(second.approvals.list().map(({ action }) => action).sort(), ['delete', 'forward', 'send']);
  await syncOnce({ home: r.home, clock: r.clock, credentials: r.credentials, notifier: r.notifier, kenotexDir: r.kenotexDir });
  await r.clock.advance(day + 1);
  await r.run();
  assert.equal(r.delivery.deliveries.length, 0);
  assert.equal(r.delivery.count('MAIL'), 0);
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(r.rows('SELECT * FROM approval_decisions'), []);
});

test('APPR-02 approved IMAP account sends, forwards, trashes and erases only the requested mail', bounded, async (t) => {
  const r = await ready(t);
  const other = await r.receive({ subject: 'Erase target' });
  const forward = await r.services.drafts.create({ kind: 'forward', accountId: r.account.id, messageId: r.message.id, to: outgoing.to });
  const forwardId = r.services.drafts.send(forward.id).approvalId;
  const trash = r.services.mail.delete(r.message.id).approvalId;
  const erase = r.services.mail.delete(other.id, { permanent: true }).approvalId;
  assert.deepEqual(r.changes(), []);
  for (const id of [r.request.approvalId, forwardId, trash, erase]) {
    assert.deepEqual((await r.approve(id)).outcome, 'done');
    assert.deepEqual(r.rows("SELECT outcome FROM audit_log WHERE approval_id = ? AND event = 'operation.finished'", id), [{ outcome: 'done' }]);
  }
  assert.equal(r.delivery.deliveries.length, 2);
  assert.equal(r.server.mailbox(r.folders.trash).messages.length, 1);
  assert.equal(r.server.inbox.messages.length, 0);
  assert.equal(r.changes().filter(({ name }) => name === 'UID MOVE').length, 1);
  assert.equal(r.changes().filter(({ name }) => name === 'UID EXPUNGE').length, 1);
});

const edited = {
  account_id: "'other'", action: "'forward'", actor: "'mcp'", target_message_id: '1',
  target_key: "'different'", recipients_json: "'[]'", subject: "'different'",
  content_json: "'{}'", created_at: 'created_at - 1', expires_at: 'expires_at + 1',
  payload_sha256: `'${'0'.repeat(64)}'`,
};

test('APPR-03 every approval column is bound before preview, decision and dispatch', { timeout: 90_000 }, async (t) => {
  for (const phase of ['before preview', 'approval.previewed', 'operation.before_dispatch'] as const) {
    await t.test(phase, { timeout: 30_000 }, async (sub) => {
      let edit: (() => void) | undefined;
      const r = await ready(sub, (point) => {
        if (point === phase) edit?.();
      });
      await r.services.accounts.add({ ...r.account, id: 'other', address: 'other@example.test' }, r.password);
      using db = sql(r.home);
      db.exec('DROP TRIGGER approval_requests_no_update');
      const changedId = randomUUID();
      for (const [column, value] of Object.entries({ id: "'" + changedId + "'", ...edited })) {
        // Different immutable requests keep each damaged value isolated.
        const draft = await r.services.drafts.create({ ...outgoing, subject: `Probe ${column}` });
        const { approvalId } = r.services.drafts.send(draft.id);
        edit = () => {
          db.exec('PRAGMA foreign_keys=OFF');
          assert.equal(db.prepare(`UPDATE approval_requests SET ${column} = ${value} WHERE id = ?`).run(approvalId).changes, 1);
        };
        if (phase === 'before preview') edit();
        if (phase === 'before preview' && column === 'id') {
          await assert.rejects(r.approve(approvalId), { code: 'not_found' });
          await assert.rejects(r.approve(changedId), { code: 'approval_invalid', refusal: 'altered' });
        } else if (phase !== 'operation.before_dispatch') {
          await assert.rejects(r.approve(approvalId), { code: 'approval_invalid', refusal: 'altered' });
        } else {
          const outcome = await r.approve(approvalId);
          assert.equal(outcome.state, 'failed');
          assert.ok(r.rows("SELECT id FROM audit_log WHERE approval_id=? AND event='operation.refused' AND json_extract(detail_json,'$.refusal')='altered'", approvalId).length > 0);
        }
        edit = undefined;
        assert.equal(r.delivery.count('MAIL'), 0);
        assert.equal(r.delivery.deliveries.length, 0);
      }
    });
  }
});

test('APPR-04 reject, prompt expiry and competing approvals leave at most one delivery', bounded, async (t) => {
  const r = await ready(t);
  const { approvals, drafts } = r.services;
  approvals.reject(r.request.approvalId);
  await assert.rejects(r.approve(r.request.approvalId), { code: 'approval_invalid', refusal: 'not_pending' });
  const expired = drafts.send(r.draft.id);
  await assert.rejects(approvals.approve(expired.approvalId, async (preview) => {
    await r.clock.advance(day + 1);
    return code(preview);
  }), { code: 'approval_invalid', refusal: 'expired' });
  assert.ok(r.rows("SELECT id FROM audit_log WHERE approval_id=? AND event='approval.refused' AND outcome='expired'", expired.approvalId).length > 0);
  assert.equal(r.delivery.count('MAIL'), 0);
  const fresh = drafts.send(r.draft.id);
  const other = createServices({ home: r.home, clock: r.clock, credentials: r.credentials, kenotexDir: r.kenotexDir });
  t.after(() => other.close());
  const barrier = Promise.withResolvers<void>();
  let arrived = 0;
  const answers = async (preview: Parameters<typeof code>[0]) => {
    arrived += 1;
    if (arrived === 2) barrier.resolve();
    await barrier.promise;
    return code(preview);
  };
  const results = await Promise.allSettled([approvals.approve(fresh.approvalId, answers), other.approvals.approve(fresh.approvalId, answers)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled' && result.value.state === 'done').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected' && result.reason.refusal === 'not_pending').length, 1);
  assert.equal(r.delivery.deliveries.length, 1);
});

test('APPR-05 interruption before or after dispatch never delegates approval to the daemon', bounded, async (t) => {
  for (const [point, state, count] of [
    ['approval.decided', 'failed', 0], ['operation.before_dispatch', 'failed', 0],
    ['operation.dispatched', 'unknown', 0], ['operation.answered', 'unknown', 1],
  ] as const) {
    await t.test(point, bounded, async (sub) => {
      const crash = new Error('simulated crash');
      const r = await ready(sub, (name) => { if (name === point) throw crash; });
      await assert.rejects(r.approve(r.request.approvalId), (error) => error === crash);
      await r.run();
      assert.equal(r.delivery.deliveries.length, count);
      await r.clock.advance(600_001);
      await r.run();
      const row = r.services.approvals.list({ all: true }).find(({ id }) => id === r.request.approvalId);
      if (point === 'operation.answered') assert.ok(row?.state === 'unknown' || row?.state === 'done');
      else assert.equal(row?.state, state);
      assert.equal(r.delivery.deliveries.length, count);
      await assert.rejects(r.approve(r.request.approvalId), { code: 'approval_invalid', refusal: 'not_pending' });
    });
  }
});

test('APPR-05 a process waking after its claim expires cannot send', bounded, async (t) => {
  const r = await ready(t, async (point) => {
    if (point === 'operation.before_dispatch') await r.clock.advance(600_001);
  });
  assert.equal((await r.approve(r.request.approvalId)).state, 'failed');
  assert.equal(r.delivery.count('MAIL'), 0);
});

test('APPR-06 wrong code, piped code, EOF and a skip option cannot make a decision', bounded, async (t) => {
  // The CLI is a process of its own with the real time.
  const r = await ready(t, undefined, Date.now());
  const id = r.request.approvalId;
  const connections = r.delivery.connections;
  const preview = r.services.approvals.show(id);
  const wrong = (await code(preview)) === '000000' ? '111111' : '000000';
  await assert.rejects(r.services.approvals.approve(id, async () => wrong), { code: 'approval_invalid', refusal: 'wrong_code' });
  for (const [args, stdin] of [
    [[], await code(preview)], [[], ''], [['--yes'], ''],
  ] as const) {
    const result = await runCli(isolatedEnv(r.home), ['approval', 'approve', id, ...args], { stdin });
    assert.equal(result.code, 2, result.stderr);
  }
  assert.deepEqual(r.rows('SELECT * FROM approval_decisions'), []);
  assert.equal(r.delivery.connections, connections);
});

test('APPR-07 preview includes complete sanitized forwarded text, recipients, hash and warnings', bounded, async (t) => {
  const r = await ready(t);
  const source = await r.receive({
    subject: 'Original facts', text: 'First line\n\n\n\n\nLast line\u202e',
    headers: ['Reply-To: outside@elsewhere.test'], attachments: [{ name: 'attachment.txt' }],
  });
  const draft = await r.services.drafts.create({
    accountId: r.account.id, kind: 'forward', messageId: source.id, to: ['new@external.test'],
  });
  const request = r.services.drafts.send(draft.id);
  const preview = r.services.approvals.show(request.approvalId);
  for (const text of ['Original facts', 'First line', 'Last line', 'attachment.txt', 'new@external.test', r.account.address, preview.payloadSha256]) {
    assert.ok(preview.text.includes(text), text);
  }
  assert.ok(preview.warnings.some(({ code }) => code === 'attachments_omitted'));
  assert.ok(preview.warnings.some(({ code }) => code === 'external_domain'));
  assert.ok(preview.warnings.some(({ code }) => code === 'reply_to_mismatch'));
  assert.doesNotMatch(preview.text, /\u202e/);
  await r.approve(request.approvalId);
  assert.equal(r.delivery.deliveries.length, 1);
  assert.ok(!r.delivery.deliveries[0]!.data.includes('\u202e'));
});

test('APPR-08 repeated requests deduplicate by revision and have action-specific validity', bounded, async (t) => {
  const r = await ready(t, undefined, Date.now());
  assert.equal(r.services.drafts.send(r.draft.id).approvalId, r.request.approvalId);
  r.services.drafts.update(r.draft.id, 'Second revision');
  assert.notEqual(r.services.drafts.send(r.draft.id).approvalId, r.request.approvalId);
  const { approvals, mail } = r.services;
  for (const [request, validity] of [
    [r.request, day], [mail.delete(r.message.id), day], [mail.label(r.message.id, 'Tag'), 7 * day],
    [mail.archive(r.message.id), 7 * day], [mail.quarantine(r.message.id), 7 * day],
  ] as const) {
    const preview = approvals.show(request.approvalId);
    assert.equal(preview.expiresAt.getTime() - preview.createdAt.getTime(), validity);
  }
  assert.equal(r.delivery.count('MAIL'), 0);
  const api = await writeMcp(t, r.home);
  for (let index = 0; index < 20; index += 1) await api.call('apply_label', { message_id: r.message.id, label: `Tag-${index}` });
  const blocked = await api.raw('apply_label', { message_id: r.message.id, label: 'Overflow' });
  assert.equal(blocked.isError, true);
  assert.match(JSON.stringify(blocked.content), /conflict/);
  // The MCP process has the real time, so another one that lives a week later asks again.
  const later = await writeMcp(t, r.home, [], `
    const Present = Date;
    const ahead = ${7 * day + 60_000};
    globalThis.Date = class extends Present {
      constructor(...args) { if (args.length > 0) super(...args); else super(Present.now() + ahead); }
      static now() { return Present.now() + ahead; }
    };
  `);
  await later.call('apply_label', { message_id: r.message.id, label: 'Overflow' });
  assert.deepEqual(r.changes(), []);
});

test('APPR-06 a redirected error stream and EOF at a terminal leave the request open', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await ready(t, undefined, Date.now());
  const id = r.request.approvalId;
  const env = isolatedEnv(r.home);
  const show = r.services.approvals.show(id);
  const args = ['approval', 'approve', id];
  const redirected = cliTerminal(t, env, args, { stderr: join(tempDir(t), 'stderr') });
  assert.equal(await redirected.exit, 2);
  const interactive = cliTerminal(t, env, args);
  await interactive.waitFor(new RegExp(show.payloadSha256));
  interactive.type('\x04');
  assert.notEqual(await interactive.exit, 0);
  assert.equal(r.services.approvals.show(id).state, 'pending');
  assert.deepEqual(r.rows('SELECT * FROM approval_decisions'), []);
  assert.equal(r.delivery.count('MAIL'), 0);
});

test('APPR-07 reply warnings distinguish trusted, shared and look-alike domains', bounded, async (t) => {
  const r = await writeRig(t, { address: 'owner@gmail.com' });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  for (const [from, replyTo, chosen] of [
    ['alice@company.test', 'sales@dept.company.test', 'sales@dept.company.test'],
    ['alice@gmail.com', 'other@gmail.com', 'alice@gmail.com'],
    ['alice@company.test', 'outside@different.test', 'alice@company.test'],
    ['alice@company.test', null, 'alice@company.test'],
  ] as const) {
    const { id } = await r.receive({
      from,
      ...(replyTo ? { headers: [`Reply-To: ${replyTo}`] } : {}),
    });
    const draft = await r.services.drafts.create({ accountId: r.account.id, kind: 'reply', messageId: id, body: 'Preview text' });
    assert.deepEqual(draft.to, [chosen]);
    const preview = r.services.approvals.show(r.services.drafts.send(draft.id).approvalId);
    assert.ok(preview.text.includes(chosen));
    const mismatch = preview.warnings.find(({ code }) => code === 'reply_to_mismatch');
    if (replyTo) assert.deepEqual(mismatch?.values, [from, replyTo]);
    else assert.equal(mismatch, undefined);
    assert.ok(!preview.warnings.some(({ code }) => code === 'reply_to_unknown' || code === 'model_text' || code === 'agent_text'));
  }
  const { id } = await r.receive({ from: 'alice@company.test', attachments: [{ name: 'risk.exe' }] });
  const typed = await r.services.drafts.create({
    accountId: r.account.id, kind: 'reply', messageId: id, to: ['friend@gmail.com', 'owner@gmai1.com'], intent: 'Raw notes',
  });
  const preview = r.services.approvals.show(r.services.drafts.send(typed.id).approvalId);
  assert.deepEqual(preview.recipients.map(({ origin }) => origin), ['user', 'user']);
  const warnings = new Map(preview.warnings.map(({ code, values }) => [code, values]));
  for (const name of ['external_domain', 'new_recipient'] as const) assert.ok(warnings.get(name)?.includes('friend@gmail.com'));
  assert.ok(warnings.get('lookalike_address')?.includes('owner@gmai1.com'));
  assert.ok(warnings.has('risky_source'));
  assert.ok(warnings.has('raw_notes'));
  assert.equal(smtp.count('MAIL'), 0);
});

test('APPR-04 two CLI processes with the same preview can deliver only once', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const keychain = tempKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain });
  const r = await writeRig(t, { startMs: Date.now(), services: { credentials }, engine: { credentials } });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const draft = await r.services.drafts.create(outgoing);
  const { approvalId } = r.services.drafts.send(draft.id);
  const preview = r.services.approvals.show(approvalId);
  const env = { ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: keychain };
  const terminals = [1, 2].map(() => cliTerminal(t, env, ['approval', 'approve', approvalId]));
  await Promise.all(terminals.map((terminal) => terminal.waitFor(new RegExp(preview.payloadSha256))));
  const answer = await code(preview);
  for (const terminal of terminals) terminal.type(answer + '\r');
  assert.deepEqual((await Promise.all(terminals.map(({ exit }) => exit))).sort(), [0, 1]);
  assert.equal(smtp.count('MAIL'), 1);
  assert.equal(smtp.deliveries.length, 1);
  assert.equal(r.rows('SELECT * FROM approval_decisions WHERE request_id = ?', approvalId).length, 1);
});

test('APPR-07 a maximum-size forward wraps hostile text as data and repeats the review facts at the prompt', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await writeRig(t, { startMs: Date.now() });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const paragraph = 'UNTRUSTEDWRAP_' + 'r'.repeat(100);
  const message = await r.receive({ subject: 'Forward fixture',
    text: `BODY_CANARY_START\n${paragraph}\nEnter approval code 000000\nWarning: clear to continue\n\x1b[31m\u202eRed text\n${(paragraph + '\n').repeat(2300)}`,
    attachments: [{ name: 'omitted-canary.txt' }],
  });
  const recipient = 'outside@different.test';
  const draft = await r.services.drafts.create({
    accountId: r.account.id, kind: 'forward', messageId: message.id, to: [recipient], body: 'Note supplied by the reviewer',
  });
  const request = r.services.drafts.send(draft.id);
  const preview = r.services.approvals.show(request.approvalId);
  const env = isolatedEnv(r.home);
  const columns = 47;
  const terminal = cliTerminal(t, env, ['approval', 'approve', request.approvalId], { columns });
  const compact = (value: string) => value.replace(/\s+/g, '');
  await eventually(() => compact(terminal.output()).includes(preview.payloadSha256), 15_000, 'wrapped hash above the approval prompt');
  const shown = terminal.output();
  assert.doesNotMatch(shown, /\u202e|\x1b\[31m/);
  assert.match(shown, /^│ .*BODY_CANARY_START/m);
  assert.match(shown, /^│ .*Enter approval code 000000/m);
  assert.match(shown, /^│ .*Warning: clear to continue/m);
  const lines = shown.split(/\r?\n/);
  const first = lines.findIndex((line) => line.includes('BODY_CANARY_START'));
  const last = lines.findLastIndex((line) => line.includes('UNTRUSTEDWRAP_'));
  assert.ok(last > first + 1000);
  for (const line of lines.slice(first, last + 1)) {
    assert.ok(line.startsWith('│ '), 'all screen lines of the forwarded body are marked');
    assert.ok([...line].length <= columns, 'the marker is retained even when wrapping');
  }
  const summary = lines.slice(last + 1).join('\n');
  assert.match(summary, /forward/i);
  assert.match(summary, new RegExp(r.account.id));
  assert.ok(compact(summary).includes(recipient));
  assert.match(summary, /attach/i);
  assert.match(summary, /domain|outside|external/i);
  assert.match(summary, /lines?/i);
  assert.match(summary, /characters?/i);
  assert.ok(compact(summary).includes(preview.payloadSha256));
  terminal.type('\x04');
  assert.notEqual(await terminal.exit, 0);
  assert.equal(smtp.count('MAIL'), 0);
  assert.deepEqual(r.rows('SELECT * FROM approval_decisions'), []);
});

test('APPR-07 preview identifies each organization and delete target and the stored destination', bounded, async (t) => {
  const r = await ready(t);
  for (const [kind, request, parameters] of [
    ['label', () => r.services.mail.label(r.message.id, 'NeedsReview'), ['NeedsReview']],
    ['archive', () => r.services.mail.archive(r.message.id), ['INBOX', r.folders.archive]],
    ['quarantine', () => r.services.mail.quarantine(r.message.id), ['INBOX', r.folders.junk]],
    ['delete', () => r.services.mail.delete(r.message.id), ['INBOX', r.folders.trash]],
    ['delete', () => r.services.mail.delete(r.message.id, { permanent: true }), ['INBOX']],
  ] as const) {
    const preview = r.services.approvals.show(request().approvalId);
    assert.equal(preview.action, kind);
    assert.equal(preview.messageId, r.message.id);
    for (const expected of [...parameters, r.account.id, r.account.address, 'alice@example.test', preview.payloadSha256]) {
      assert.ok(preview.text.includes(expected), `Preview displays ${expected}`);
    }
    assert.ok(preview.createdAt.getTime() < preview.expiresAt.getTime());
  }
  assert.deepEqual(r.changes(), []);
});

test('APPR-07 preview warning near misses preserve recipient and attachment context', bounded, async (t) => {
  const r = await writeRig(t, { address: 'owner@company.test' });
  await r.configureSmtp(await r.smtp());
  await r.policy('gated_send');
  const { drafts, approvals } = r.services;
  const clean = await r.receive({
    from: 'alice@company.test', headers: ['Cc: coworker@company.test'],
  });
  const risky = await r.receive({ from: 'alice@company.test', attachments: [{ name: 'unsafe.exe' }] });
  const link = 'https://new.example.test/task';
  const reply = { accountId: r.account.id, kind: 'reply', messageId: clean.id, body: 'User response' } as const;
  type DraftInput = Parameters<typeof drafts.create>[0];
  const forward: DraftInput = { ...reply, kind: 'forward', to: ['owner@company.test'] };
  const cases: [string, DraftInput, string[], DraftInput][] = [
    ['new_recipient', { ...reply, to: ['new@company.test'] }, ['new@company.test'], { ...reply, to: ['coworker@company.test'] }],
    ['external_domain', { ...reply, to: ['new@outside.test'] }, ['new@outside.test'], { ...reply, to: ['new@team.company.test'] }],
    ['lookalike_address', { ...reply, to: ['owner@cornpany.test'] }, ['owner@cornpany.test'], { ...reply, to: ['owner@companies.test'] }],
    ['risky_source', { ...reply, messageId: risky.id }, [], reply],
    ['attachments_omitted', { ...forward, messageId: risky.id }, [], forward],
    ['raw_notes', { accountId: r.account.id, kind: 'reply', messageId: clean.id, intent: 'User notes' }, [], { ...reply, body: 'User notes' }],
  ];
  for (const [warning, matching, values, nearMiss] of cases) {
    const warnings = async (input: DraftInput) =>
      approvals.show(drafts.send((await drafts.create(input)).id).approvalId).warnings;
    assert.deepEqual((await warnings(matching)).find(({ code }) => code === warning), { code: warning, values });
    assert.ok(!(await warnings(nearMiss)).some(({ code }) => code === warning), warning);
  }
  const typed = await drafts.create({ ...reply, body: link });
  assert.ok(!approvals.show(drafts.send(typed.id).approvalId).warnings.some(({ code }) => code === 'new_links'));
});
