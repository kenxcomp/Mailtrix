import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { errorResultSchema } from '../../src/domain/contracts/schemas.ts';
import { FakeKenotex } from '../support/fake-kenotex.ts';
import { mail as message } from '../support/mail.ts';
import { childEnv, CLI_ENTRY, NOT_MACOS, runCli, tempKeychain } from '../support/system.ts';
import { cliTerminal, openTerminal } from '../support/terminal.ts';
import { vendorRig } from './vendor-harness.ts';
import { bounded, code, day, outgoing, writeRig } from './write-harness.ts';
import { isolatedEnv, writeMcp } from './write-mcp-harness.ts';

test('AUD-01 audited requests, decisions, write attempts and outcomes retain IDs without payloads', bounded, async (t) => {
  const r = await writeRig(t);
  const source = await r.receive({ subject: 'AUDIT_SUBJECT_CANARY', text: 'AUDIT_BODY_CANARY' });
  const { accounts, drafts, approvals, mail, audit } = r.services;
  assert.throws(() => mail.archive(source.id), { code: 'write_not_allowed' });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  await accounts.setFolder(r.account.id, 'junk', r.folders.junk);
  const draft = await drafts.create({ ...outgoing, kind: 'reply', messageId: source.id, to: ['AUDIT_RECIPIENT_CANARY@example.test'], cc: outgoing.to, subject: 'AUDIT_DRAFT_CANARY' });
  drafts.update(draft.id, 'AUDIT_NEW_BODY_CANARY');
  smtp.refused.add('AUDIT_RECIPIENT_CANARY@example.test');
  r.server.fault = ({ name }) => name === 'APPEND' ? { kind: 'reply', tagged: 'NO cannot append' } : undefined;
  const send = drafts.send(draft.id);
  await assert.rejects(approvals.approve(send.approvalId, async (preview) => (await code(preview)) === '000000' ? '111111' : '000000'),
    { code: 'approval_invalid', refusal: 'wrong_code' });
  assert.equal((await r.approve(send.approvalId)).outcome, 'done');
  const reject = mail.label(source.id, 'Later');
  approvals.reject(reject.approvalId);
  drafts.discard(draft.id);
  const events = audit.list({ accountId: r.account.id, limit: 100 }).entries;
  for (const event of ['account.smtp_changed', 'account.write_policy_changed', 'account.folder_changed',
    'draft.created', 'draft.changed', 'draft.discarded', 'request.refused', 'approval.requested', 'approval.approved',
    'approval.rejected', 'approval.refused', 'operation.started', 'operation.finished'] as const) {
    assert.ok(events.some((row) => row.event === event && row.account_id === r.account.id), event);
  }
  const assoc = events.filter(({ approval_id }) => approval_id === send.approvalId);
  assert.ok(assoc.every(({ message_id }) => message_id === source.id));
  assert.equal(assoc.find(({ event }) => event === 'approval.refused')?.outcome, 'wrong_code');
  const finish = assoc.find(({ event }) => event === 'operation.finished');
  assert.equal(finish?.outcome, 'done');
  assert.equal(finish?.detail.refused_recipients, 1);
  assert.equal(finish?.detail.sent_copy, 'failed');
  assert.doesNotMatch(JSON.stringify(r.rows('SELECT * FROM audit_log')), /AUDIT_(SUBJECT|BODY|RECIPIENT|DRAFT|NEW_BODY)_CANARY/);
  assert.equal(audit.verify().ok, true);
});

test('SEC-10 SMTP and Kenotex echoed secrets stay off disk and out of errors, prompts and MCP', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const logs: unknown[] = [];
  const logger = { log: (...args: unknown[]) => { logs.push(args); } };
  const password = 'SMTP_PASSWORD_CANARY_57c16af';
  const r = await writeRig(t, { startMs: Date.now(), imap: { password }, services: { logger }, engine: { logger } });
  const source = await r.receive({ text: 'MAIL_BODY_CANARY_8441e9' });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const draft = await r.services.drafts.create(outgoing);
  const receipt = r.services.drafts.send(draft.id);
  smtp.fault = ({ name }) => name === 'MAIL' ? { kind: 'raw', bytes: `550 rejected ${password}\r\n` } : undefined;
  const output: unknown[] = [];
  async function capture(action: () => Promise<{ state: string }>, secret: string) {
    const result = await action().catch((error: unknown) => {
      assert.ok(!inspect(error, { depth: null }).includes(secret), 'secret absent from thrown errors');
      throw error;
    });
    assert.equal(result.state, 'failed');
    output.push(result);
  }
  await capture(() => r.services.approvals.approve(receipt.approvalId, async (preview) => {
    output.push(preview.text);
    return code(preview);
  }), password);
  assert.equal(smtp.count('MAIL'), 1);
  assert.equal(smtp.deliveries.length, 0);
  const ktx = await FakeKenotex.start(r.kenotexDir);
  t.after(() => ktx.stop());
  await r.services.kenotex.enable({ accountIds: [r.account.id], categoryId: ktx.categories[0]!.id });
  ktx.intercept = ({ method }) => method === 'POST' ? { status: 401, json: { ok: false, error: { code: ktx.token } } } : undefined;
  const item = await r.services.kenotex.propose(source.id, { title: 'An explicit title' });
  await capture(() => r.approve(item.approvalId), ktx.token);
  assert.deepEqual(ktx.authorized.filter(({ method }) => method === 'POST').map(({ authorization }) => authorization), [`Bearer ${ktx.token}`]);
  assert.equal(ktx.items.length, 0);
  await r.run();
  output.push(await runCli(isolatedEnv(r.home), ['approval', 'list', '--all', '--json']));
  const api = await writeMcp(t, r.home);
  output.push(await api.call('list_approvals', { all: true }));
  output.push(r.services.audit.list(), r.services.audit.verify());
  const audit = r.rows('SELECT * FROM audit_log');
  const disk = readdirSync(r.home, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name)));
  for (const secret of [password, ktx.token]) {
    assert.ok(!Buffer.concat(disk).includes(secret), 'secret absent from application files');
    assert.ok(!inspect([audit, logs, output, r.notifier.delivered], { depth: null, maxArrayLength: null, maxStringLength: null }).includes(secret), 'secret absent from public results and diagnostics');
  }
  assert.doesNotMatch(JSON.stringify([logs, audit]), /MAIL_BODY_CANARY_8441e9/);
});

test('AUD-01 every mail write emits joined request, decision, dispatch and outcome records', bounded, async (t) => {
  const r = await writeRig(t);
  const { drafts, mail } = r.services;
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  for (const kind of ['send', 'forward', 'label', 'archive', 'quarantine', 'trash', 'erase', 'save_draft'] as const) {
    const source = await r.receive({ subject: `Sensitive ${kind}`, text: 'AUDIT_PRIVATE_BODY_CANARY' });
    if (kind === 'save_draft') {
      const draft = await drafts.create({ accountId: r.account.id, kind: 'reply', messageId: source.id, body: 'AUDIT_PRIVATE_BODY_CANARY', saveTo: 'provider' });
      await r.run();
      const events = r.services.audit.list().entries.filter(({ detail }) => detail.draft === draft.id);
      for (const kind of ['operation.queued', 'operation.started', 'operation.finished']) {
        assert.ok(events.some(({ event, message_id, approval_id, account_id }) => event === kind && message_id === source.id && approval_id === null && account_id === r.account.id), kind);
      }
      continue;
    }
    const request = kind === 'send' || kind === 'forward'
      ? drafts.send((await drafts.create({ accountId: r.account.id, kind: kind === 'send' ? 'reply' : 'forward', messageId: source.id, to: outgoing.to, body: outgoing.body })).id)
      : kind === 'label' ? mail.label(source.id, 'Later')
      : kind === 'archive' ? mail.archive(source.id)
      : kind === 'quarantine' ? mail.quarantine(source.id) : mail.delete(source.id, { permanent: kind === 'erase' });
    assert.equal((await r.approve(request.approvalId)).state, 'done');
    const events = r.services.audit.list().entries.filter(({ approval_id }) => approval_id === request.approvalId);
    for (const kind of ['approval.requested', 'approval.approved', 'operation.started', 'operation.finished']) {
      assert.ok(events.some(({ event, message_id, account_id }) => event === kind && message_id === source.id && account_id === r.account.id), kind);
    }
    assert.equal(events.find(({ event }) => event === 'operation.finished')?.outcome, 'done');
    assert.doesNotMatch(JSON.stringify(events), /AUDIT_PRIVATE_BODY_CANARY|first@example\.test/);
  }
  assert.equal(r.services.audit.verify().ok, true);
});

test('AUD-01 removing the account during an approved send preserves the audit trail without sending', bounded, async (t) => {
  const r = await writeRig(t, { services: { checkpoint: async (name) => {
    if (name === 'operation.before_dispatch') await r.services.accounts.remove(r.account.id);
  } } });
  const source = await r.receive();
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const draft = await r.services.drafts.create({ accountId: r.account.id, kind: 'reply', messageId: source.id, body: 'Remove account canary' });
  const request = r.services.drafts.send(draft.id);
  assert.equal((await r.approve(request.approvalId)).state, 'failed');
  assert.equal(smtp.count('MAIL'), 0);
  const events = r.services.audit.list().entries.filter(({ approval_id }) => approval_id === request.approvalId);
  assert.ok(events.some(({ event }) => event === 'approval.approved'));
  assert.ok(events.some(({ event, outcome }) => event === 'operation.finished' && outcome?.startsWith('failed:')));
  assert.ok(events.every(({ account_id, message_id }) => account_id === r.account.id && message_id === source.id));
  assert.equal(r.services.audit.verify().ok, true);
});

test('SEC-10 the real approval CLI and its child argument vectors never include the SMTP password', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const secret = 'TERMINAL_PASSWORD_CANARY_8ca54b';
  const keychain = tempKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain });
  const r = await writeRig(t, { startMs: Date.now(), imap: { password: secret }, services: { credentials }, engine: { credentials } });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  smtp.fault = ({ name }) => name === 'MAIL' ? { kind: 'raw', bytes: `550 rejected ${secret}\r\n` } : undefined;
  const draft = await r.services.drafts.create(outgoing);
  const request = r.services.drafts.send(draft.id);
  const preview = r.services.approvals.show(request.approvalId);
  const capture = join(r.kenotexDir, '..', 'arguments.jsonl');
  const preload = `
    import subprocess from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const record = (args) => appendFileSync(${JSON.stringify(capture)}, JSON.stringify(args) + '\\n');
    record(process.argv);
    for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
      const original = subprocess[name];
      subprocess[name] = function (file, args, ...rest) {
        record([file, ...(Array.isArray(args) ? args : [])]);
        return original.call(this, file, args, ...rest);
      };
    }
    syncBuiltinESMExports();
  `;
  const terminal = openTerminal(t, [
    process.execPath, '--import', 'data:text/javascript,' + encodeURIComponent(preload), CLI_ENTRY, 'approval', 'approve', request.approvalId, '--json',
  ], childEnv({ ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: keychain }));
  await terminal.waitFor(new RegExp(preview.payloadSha256));
  terminal.type((await code(preview)) + '\r');
  assert.equal(await terminal.exit, 1);
  assert.equal(smtp.count('MAIL'), 1);
  assert.equal(smtp.deliveries.length, 0);
  const json = terminal.output().split(/\r?\n/).findLast((line) => line.startsWith('{')) ?? '';
  assert.equal(errorResultSchema.parse(JSON.parse(json)).error.code, 'send_rejected');
  assert.ok(!json.includes(secret), 'the JSON error excludes the SMTP password');
  const argumentsUsed = readFileSync(capture, 'utf8');
  assert.match(argumentsUsed, /find-generic-password/);
  for (const representation of [secret, Buffer.from(secret).toString('hex'), Buffer.from(secret).toString('base64')]) {
    assert.ok(!argumentsUsed.includes(representation), 'secrets are absent from every process argument');
    assert.ok(!terminal.output().includes(representation), 'secrets are absent from the prompt and error');
  }
});

test('SEC-10 Kenotex echoed token stays out of the approval CLI JSON error', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await writeRig(t, { startMs: Date.now() });
  const source = await r.receive();
  const fake = await FakeKenotex.start(r.kenotexDir, { identity: 'test' });
  t.after(() => fake.stop());
  await r.services.kenotex.enable({ accountIds: [r.account.id], categoryId: fake.categories[0]!.id });
  fake.intercept = ({ method, authorization }) => method === 'POST'
    ? { status: 401, json: { ok: false, error: { code: authorization } } } : undefined;
  const { approvalId } = await r.services.kenotex.propose(source.id, { title: 'Rejected todo' });
  const preview = r.services.approvals.show(approvalId);
  const terminal = cliTerminal(t, isolatedEnv(r.home), ['approval', 'approve', approvalId, '--json']);
  await terminal.waitFor(new RegExp(preview.payloadSha256));
  terminal.type((await code(preview)) + '\r');
  assert.equal(await terminal.exit, 1);
  assert.deepEqual(fake.authorized.filter(({ method }) => method === 'POST').map(({ authorization }) => authorization), [`Bearer ${fake.token}`]);
  assert.equal(fake.items.length, 0);
  const json = terminal.output().split(/\r?\n/).findLast((line) => line.startsWith('{')) ?? '';
  assert.equal(errorResultSchema.parse(JSON.parse(json)).error.code, 'kenotex_unavailable');
  assert.ok(!terminal.output().includes(fake.token), 'the terminal and JSON error exclude the Kenotex token');
});

test('AUD-01 Kenotex enable, approved creation and disable appear in the same chain', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await writeRig(t);
  const ktx = await FakeKenotex.start(r.kenotexDir);
  t.after(() => ktx.stop());
  const source = await r.receive({ text: 'AUDIT_MAIL_BODY_CANARY' });
  await r.services.kenotex.enable({ accountIds: [r.account.id], categoryId: ktx.categories[0]!.id });
  for (const kind of ['todo', 'event'] as const) {
    const receipt = await r.services.kenotex.propose(source.id, kind === 'todo' ? { kind, title: 'Audit todo' } :
      { kind, title: 'Audit event', start: '2026-06-16', end: '2026-06-17' });
    assert.equal((await r.approve(receipt.approvalId)).state, 'done');
    const rows = r.services.audit.list().entries.filter(({ approval_id }) => approval_id === receipt.approvalId);
    for (const expected of ['approval.requested', 'approval.approved', 'operation.started', 'operation.finished']) {
      assert.ok(rows.some(({ event, account_id, message_id }) => event === expected && account_id === r.account.id && message_id === source.id));
    }
    assert.equal(rows.find(({ event }) => event === 'operation.finished')?.outcome, 'done');
    assert.ok(!JSON.stringify(rows).includes(ktx.token));
    assert.doesNotMatch(JSON.stringify(rows), /AUDIT_MAIL_BODY_CANARY/);
  }
  r.services.kenotex.disable();
  assert.equal(r.services.audit.list().entries.filter(({ event }) => event === 'kenotex.changed').length, 2);
  assert.equal(r.services.audit.verify().ok, true);
});

test('AUD-01 refusals preserve their audit attribution and leave the providers unchanged', bounded, async (t) => {
  const r = await writeRig(t, { startMs: Date.now() });
  const source = await r.receive();
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  const { drafts, mail, approvals, audit, kenotex } = r.services;
  const reply = { ...outgoing, kind: 'reply', messageId: source.id } as const;
  const send = await drafts.create(reply);
  const forward = await drafts.create({ ...reply, kind: 'forward' });
  const date = (days: number) => new Date(r.clock.now().getTime() + days * day).toISOString().slice(0, 10);
  function check(event: string, actor: string, outcome: string, approvalId: string | null = null) {
    const row = audit.list({ limit: 1 }).entries[0];
    assert.deepEqual(row && [row.event, row.actor, row.account_id, row.message_id, row.approval_id, row.outcome],
      [event, actor, r.account.id, source.id, approvalId, outcome]);
  }
  for (const [action, request] of [
    ['send', () => drafts.send(send.id)],
    ['forward', () => drafts.send(forward.id)],
    ['delete', () => mail.delete(source.id)],
    ['label', () => mail.label(source.id, 'Later')],
    ['archive', () => mail.archive(source.id)],
    ['quarantine', () => mail.quarantine(source.id)],
    ['kenotex_todo', () => kenotex.propose(source.id, { title: 'Todo' })],
    ['kenotex_event', () => kenotex.propose(source.id, { kind: 'event', title: 'Event', start: date(1), end: date(2) })],
    ['create provider draft', () => drafts.create({ ...reply, saveTo: 'provider' })],
    ['save existing draft', () => drafts.save(send.id)],
  ] as const) {
    await t.test(action, async () => {
      await assert.rejects(async () => request(), { code: 'write_not_allowed' });
      check('request.refused', 'cli', 'failed:write_not_allowed');
    });
  }
  await t.test('Kenotex is enabled for a different account', { skip: NOT_MACOS }, async (sub) => {
    const other = { ...r.account, id: 'other', address: 'other@example.test' };
    await r.services.accounts.add(other, r.password);
    const fake = await FakeKenotex.start(r.kenotexDir, { identity: 'test' });
    sub.after(() => fake.stop());
    await kenotex.enable({ accountIds: [other.id], categoryId: fake.categories[0]!.id });
    try {
      const before = fake.requests.length;
      await assert.rejects(async () => kenotex.propose(source.id, { title: 'Uncovered account' }), { code: 'write_not_allowed' });
      check('request.refused', 'cli', 'failed:write_not_allowed');
      assert.equal(fake.requests.length, before);
    } finally {
      kenotex.disable();
    }
  });
  assert.deepEqual(r.rows('SELECT * FROM approval_requests'), []);
  await r.policy('gated_send');
  const api = await writeMcp(t, r.home);
  await t.test('open MCP request limit', async () => {
    for (let i = 0; i < 20; i++) await api.call('apply_label', { message_id: source.id, label: `Label-${i}` });
    const refused = await api.raw('apply_label', { message_id: source.id, label: 'Overflow' });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /conflict/);
    check('request.refused', 'mcp', 'failed:conflict');
  });

  for (const reason of ['wrong_code', 'not_pending', 'expired', 'policy', 'settings'] as const) {
    await t.test(reason === 'policy' ? 'policy lowering rejects the open request' : reason, { skip: reason === 'settings' && NOT_MACOS }, async (sub) => {
      let change = async () => {};
      let id: string;
      if (reason === 'settings') {
        const fake = await FakeKenotex.start(r.kenotexDir, { identity: 'test' });
        sub.after(() => fake.stop());
        await kenotex.enable({ accountIds: [r.account.id], categoryId: fake.categories[0]!.id });
        id = (await kenotex.propose(source.id, { title: 'Todo' })).approvalId;
        change = async () => { kenotex.disable(); };
        sub.after(() => assert.equal(fake.requests.filter(({ method }) => method === 'POST').length, 0));
      } else {
        id = mail.label(source.id, `Decision-${reason}`).approvalId;
        if (reason === 'not_pending') change = async () => { approvals.reject(id); };
        if (reason === 'expired') change = () => r.clock.advance(7 * day + 1);
        if (reason === 'policy') change = async () => {
          await r.policy('read_only');
          const rejection = audit.list({ limit: 10 }).entries.find(({ event, approval_id }) =>
            event === 'approval.rejected' && approval_id === id);
          assert.deepEqual(rejection && [rejection.actor, rejection.account_id, rejection.message_id, rejection.outcome],
            ['cli', r.account.id, source.id, 'policy']);
        };
      }
      try {
        await assert.rejects(approvals.approve(id, async (preview) => {
          await change();
          const correct = await code(preview);
          return reason === 'wrong_code' ? (correct === '000000' ? '111111' : '000000') : correct;
        }), { code: 'approval_invalid', refusal: reason === 'policy' ? 'not_pending' : reason });
        check('approval.refused', 'cli', reason === 'policy' ? 'not_pending' : reason, id);
      } finally {
        if (reason === 'policy') await r.policy('gated_send');
      }
    });
  }
  await t.test('Gmail permanent deletion', async (sub) => {
    const gmail = vendorRig(sub);
    const { api, oauth } = await gmail.gmail();
    await gmail.add(oauth, api.address);
    api.deliver(message({ to: api.address }));
    assert.ok((await (await gmail.engine()).runOnce({ force: true })).accounts[0]?.ok);
    await gmail.login(oauth, (login) => gmail.services.accounts.setWritePolicy('gmail', 'gated_send', {
      login, confirm: async () => 'gmail',
    }));
    const id = String(gmail.rows('SELECT id FROM messages')[0]?.id);
    assert.throws(() => gmail.services.mail.delete(id, { permanent: true }), { code: 'unsupported' });
    const row = gmail.services.audit.list({ limit: 1 }).entries[0];
    assert.deepEqual(row && [row.event, row.actor, row.account_id, row.message_id, row.approval_id, row.outcome],
      ['request.refused', 'cli', 'gmail', id, null, 'failed:unsupported']);
    assert.equal(api.host.requests.filter(({ method }) => method !== 'GET').length, 0);
    assert.equal(gmail.services.audit.verify().ok, true);
  });
  assert.equal(smtp.count('MAIL'), 0);
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(r.rows('SELECT * FROM operations'), []);
  const verified = await runCli(isolatedEnv(r.home), ['audit', 'verify', '--json']);
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).ok, true);
});
