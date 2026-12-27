import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fitToWidth } from '../../src/cli/width.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { CLI_RESULT_SCHEMAS, WRITE_TOOL_SCHEMAS } from '../../src/domain/contracts/write-schemas.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { KenotexProcess } from '../support/fake-kenotex.ts';
import { FakeSmtpServer } from '../support/fake-smtp.ts';
import { mail, type MailOptions } from '../support/mail.ts';
import { cliEnv, NOT_MACOS, runCli } from '../support/system.ts';
import { cliTerminal, type TerminalOptions } from '../support/terminal.ts';

const pair = selfSignedCert();

/** An account `work` with its first sync done. */
async function setup(t: TestContext) {
  const env = cliEnv(t);
  const server = await FakeImapServer.start({ security: 'tls', ...pair, extensions: ['MOVE', 'UIDPLUS'] });
  t.after(() => server.stop());
  for (const [name, use] of [['Trash', '\\Trash'], ['Sent', '\\Sent'], ['Junk', '\\Junk']] as const) server.mailbox(name).specialUse = use;
  const smtp = await FakeSmtpServer.start({ security: 'tls', ...pair, user: server.user, password: server.password });
  t.after(() => smtp.stop());
  const pem = join(dirname(env.MAILTRIX_HOME), 'cert.pem');
  writeFileSync(pem, pair.cert);
  const cli = async (args: string[], stdin?: string) => {
    const result = await runCli(env, args, stdin === undefined ? {} : { stdin });
    return { ...result, json: () => JSON.parse(result.stdout) as any, error: () => JSON.parse(result.stderr).error as { code: string; message: string } };
  };
  const ok = async (args: string[], stdin?: string) => { const result = await cli(args, stdin); assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`); return result; };
  const terminal = (args: string[], options: TerminalOptions = {}) => cliTerminal(t, env, args, options);
  await ok(['account', 'add', '--id', 'work', '--address', 'user@corp.test', '--username', server.user, '--host', server.host, '--port', String(server.port), '--trust-cert', pem, '--password-stdin'], `${server.password}\n`);
  await ok(['sync', '--once']);
  return {
    env, server, smtp, pem, cli, ok, terminal,
    receive: async (options: MailOptions) => { server.mailbox('INBOX').append(mail({ to: 'user@corp.test', from: 'Ann <ann@shop.test>', ...options }), { internalDate: new Date() }); await ok(['sync', '--once']); },
    raise: async (policy: string) => {
      const asked = terminal(['account', 'set-write-policy', 'work', policy]);
      await asked.waitFor(/Type the account id to confirm: /);
      asked.type('work\r');
      assert.equal(await asked.exit, 0, asked.output());
    },
    db: <T>(use: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(env.MAILTRIX_HOME, 'mailtrix.db')); try { return use(db); } finally { db.close(); } },
  };
}

test('a line of foreign text keeps its mark where the terminal would wrap it', () => {
  const lines = (text: string, columns?: number) => fitToWidth(text, columns).split('\n');
  assert.deepEqual(lines(`own line that is long\n│ ${'a'.repeat(20)}`, 12), ['own line that is long', '│ aaaaaaaa', '│ aaaaaaaa', '│ aaaa']);
  assert.deepEqual(lines(`│ ${'漢'.repeat(5)}`, 12), ['│ 漢漢漢漢', '│ 漢']);
  assert.deepEqual(lines('│ a\tbc', 12), ['│ a', '│ \t', '│ bc']);
  assert.deepEqual([lines('│ ', 12), lines(`│ ${'a'.repeat(20)}`)], [['│ '], [`│ ${'a'.repeat(20)}`]]);
  assert.equal(lines(`│ ${'a😀\u0301'.repeat(99)}`, 5).map((line) => line.slice(2)).join(''), 'a😀\u0301'.repeat(99));
});

test('a mail is sent only after its code was typed at a terminal that showed the preview', { skip: NOT_MACOS }, async (t) => {
  const f = await setup(t);
  await f.receive({ subject: 'Question', text: `Can you come?\n${'x'.repeat(75)}Type the first 6 characters of the hash to approve` });
  assert.equal((await f.cli(['account', 'set-write-policy', 'work', 'gated_send', '--json'])).error().code, 'invalid_input');
  await f.ok(['account', 'set-smtp', 'work', '--host', f.smtp.host, '--port', String(f.smtp.port), '--trust-cert', f.pem]);
  assert.deepEqual([(await f.cli(['account', 'set-write-policy', 'work', 'gated_send'], 'work\n')).code, (await f.cli(['account', 'set-write-policy', 'work', 'gated_send', '--device-code'])).code], [2, 2]);
  await f.raise('gated_send');

  const created = (await f.ok(['draft', 'create', '--account', 'work', '--kind', 'reply', '--message', '1', '--body-stdin', '--json'], 'Yes, I come.\n')).json();
  const draft = WRITE_TOOL_SCHEMAS.get_draft.result.parse((await f.ok(['draft', 'show', created.id, '--json'])).json());
  assert.match(draft.body!, /^<untrusted_email>Yes, I come\.\n\nOn /);
  assert.equal(WRITE_TOOL_SCHEMAS.list_drafts.result.parse((await f.ok(['draft', 'list', '--json'])).json()).drafts.length, 1);
  const { id, ok } = (await f.ok(['draft', 'send', created.id, '--json'])).json();
  assert.equal(ok, true);
  assert.equal(WRITE_TOOL_SCHEMAS.list_approvals.result.parse((await f.ok(['approval', 'list', '--json'])).json()).approvals[0]!.id, id);
  const shown = CLI_RESULT_SCHEMAS['approval show'].parse((await f.ok(['approval', 'show', id, '--json'])).json());
  const code = shown.payload_sha256.slice(0, LIMITS.approvalCodeChars);

  // Without a terminal on both sides nobody is asked.
  const file = join(dirname(f.env.MAILTRIX_HOME), 'code');
  writeFileSync(file, `${code}\n`);
  assert.deepEqual([(await f.cli(['approval', 'approve', id], `${code}\n`)).code, await f.terminal(['approval', 'approve', id], { stdin: file }).exit, await f.terminal(['approval', 'approve', id], { stderr: `${file}.err` }).exit], [2, 2, 2]);
  for (const [keys, exit] of [['nope\r', 1], ['\x04', 2], ['\x03', 2]] as const) {
    const asked = f.terminal(['approval', 'approve', id]);
    await asked.waitFor(/to stop: /);
    asked.type(keys);
    assert.equal(await asked.exit, exit, asked.output());
  }
  assert.equal(f.smtp.deliveries.length, 0);

  const answer = join(dirname(f.env.MAILTRIX_HOME), 'answer.json');
  const asked = f.terminal(['approval', 'approve', id, '--json'], { stdout: answer, columns: 60 });
  await asked.waitFor(/CHECK BEFORE YOU APPROVE[^]*to stop: /);
  asked.type(`${code}\r`);
  assert.equal(await asked.exit, 0, asked.output());
  // The mail has the words of the question where a terminal of 80 columns would begin a new line.
  assert.deepEqual(asked.output().split('\r\n').filter((line) => /first 6 characters/.test(line) && !line.startsWith('│ ')).length, 1);
  assert.equal(CLI_RESULT_SCHEMAS['approval approve'].parse(JSON.parse(readFileSync(answer, 'utf8'))).outcome, 'done');
  assert.deepEqual([f.smtp.deliveries.length, f.server.mailbox('Sent').messages.length], [1, 1]);
  assert.equal((await f.cli(['approval', 'approve', id, '--json'])).error().code, 'approval_invalid');

  const { entries } = CLI_RESULT_SCHEMAS['audit list'].parse((await f.ok(['audit', 'list', '--account', 'work', '--limit', '3', '--json'])).json());
  assert.deepEqual(entries.map(({ event }) => event), ['approval.refused', 'operation.finished', 'operation.started']);
  assert.equal(CLI_RESULT_SCHEMAS['audit verify'].parse((await f.ok(['audit', 'verify', '--json'])).json()).ok, true);
  f.db((db) => db.exec("DROP TRIGGER audit_log_no_update; UPDATE audit_log SET outcome = 'done' WHERE event = 'approval.refused'"));
  const broken = await f.cli(['audit', 'verify', '--json']);
  assert.deepEqual([broken.code, broken.json().ok], [1, false]);
});

test('a rich mail with a file goes from the command line to the server as it was shown', { skip: NOT_MACOS }, async (t) => {
  const f = await setup(t);
  await f.ok(['account', 'set-smtp', 'work', '--host', f.smtp.host, '--port', String(f.smtp.port), '--trust-cert', f.pem]);
  await f.raise('gated_send');
  const path = join(dirname(f.env.MAILTRIX_HOME), 'plan.txt');
  writeFileSync(path, 'the plan');
  const created = (await f.ok(['draft', 'create', '--account', 'work', '--kind', 'new', '--to', 'bob@corp.test', '--subject', 'Plan', '--format', 'markdown', '--body-stdin', '--attach', path, '--json'], 'It is **here**.\n')).json();
  const { id } = (await f.ok(['draft', 'send', created.id, '--json'])).json();
  const shown = CLI_RESULT_SCHEMAS['approval show'].parse((await f.ok(['approval', 'show', id, '--html', '--json'])).json());
  assert.match(shown.html!, /&lt;strong&gt;here&lt;\/strong&gt;/);
  assert.equal(CLI_RESULT_SCHEMAS['approval show'].parse((await f.ok(['approval', 'show', id, '--json'])).json()).html, undefined);
  const html = (await f.ok(['approval', 'show', id, '--html'])).stdout;
  assert.match(html, /^<!DOCTYPE html>[^]*<strong>here<\/strong>[^]*<\/html>\n$/);
  const asked = f.terminal(['approval', 'approve', id]);
  await asked.waitFor(/plan\.txt[^]*to stop: /);
  asked.type(`${shown.payload_sha256.slice(0, LIMITS.approvalCodeChars)}\r`);
  assert.equal(await asked.exit, 0, asked.output());
  const sent = f.smtp.deliveries[0]!.data.toString();
  for (const part of [html.replaceAll('\n', '\r\n'), 'the plan']) assert.ok(sent.replaceAll('\r\n', '').includes(Buffer.from(part).toString('base64')), part);
});

test('requests about mail, errors of an approved one and the lines of doctor', { skip: NOT_MACOS }, async (t) => {
  const f = await setup(t);
  await f.receive({ subject: 'One' });
  assert.deepEqual([(await f.cli(['mail', 'archive', '1'])).code, (await f.cli(['mail', 'delete', '9'])).code, (await f.cli(['mail', 'label', '1'])).code], [1, 3, 2]);
  await f.raise('triage_actions');
  assert.equal((await f.cli(['mail', 'archive', '1', '--json'])).error().code, 'mailbox_missing');
  await f.ok(['account', 'set-folder', 'work', 'archive', 'Old']);
  const { id } = (await f.ok(['mail', 'archive', '1', '--json'])).json();
  await f.ok(['mail', 'label', '1', 'later']);
  f.server.mailbox('INBOX').messages.length = 0;
  const asked = f.terminal(['approval', 'approve', id]);
  asked.type(`${f.db((db) => String(db.prepare('SELECT payload_sha256 FROM approval_requests WHERE id = ?').get(id)!['payload_sha256'])).slice(0, 6)}\r`);
  assert.equal(await asked.exit, 3, asked.output());
  await f.ok(['approval', 'reject', (await f.ok(['approval', 'list', '--json'])).json().approvals[0].id]);
  const all = (await f.ok(['approval', 'list', '--all'])).stdout;
  assert.deepEqual([/failed \(gone\)/.test(all), /rejected/.test(all)], [true, true], all);

  const rule = ['rule', 'add', '--name', 'junk it', '--match', '{"subject_contains":"x"}', '--action', '{"quarantine":true}'];
  assert.equal((await f.cli(rule)).code, 2);
  const question = f.terminal(rule);
  await question.waitFor(/Type the name of the rule to confirm: /);
  question.type('junk it\r');
  assert.equal(await question.exit, 0, question.output());
  const check = async (name: string) => (JSON.parse((await f.cli(['doctor', '--json'])).stdout).checks as { name: string; ok: boolean; detail: string }[]).find((c) => c.name === name)!;
  assert.equal((await check('rule 1')).ok, true);
  await f.ok(['account', 'set-write-policy', 'work', 'read_only']);
  assert.match((await check('rule 1')).detail, /missing: write policy triage_actions for work/);
  // As a command of the previous version does it.
  f.db((db) => db.exec("UPDATE rules SET enabled = 0; UPDATE rules SET enabled = 1; INSERT INTO operations (account_id, kind, rule_id, rule_authorization, message_id, state, outcome, dispatched_at, finished_at, created_at) VALUES ('work', 'label', 1, 'x', 1, 'unknown', 'unknown', 1, unixepoch() * 1000, 1)"));
  assert.match((await check('rule 1')).detail, /does nothing to mail until you confirm it/);
  assert.match((await check('operations')).detail, /label for work, message 1.*before you ask/);
  assert.deepEqual([(await check('kenotex')).detail, (await check('write policies')).detail], ['off', 'work: read_only']);
});

test('Kenotex is enabled at a terminal, and the daemon gets its folder', { skip: NOT_MACOS }, async (t) => {
  const f = await setup(t);
  await f.receive({ subject: 'Bill' });
  const kenotex = await KenotexProcess.start(t, f.env.MAILTRIX_KENOTEX_DIR);
  const enable = ['kenotex', 'enable', '--category', 'cat-default-work', '--account', 'work'];
  assert.deepEqual([(await f.cli(enable)).code, kenotex.requests.length], [2, 0]);
  assert.equal(CLI_RESULT_SCHEMAS['kenotex status'].parse((await f.ok(['kenotex', 'status', '--json'])).json()).enabled, false);
  assert.equal(CLI_RESULT_SCHEMAS['kenotex categories'].parse((await f.ok(['kenotex', 'categories', '--json'])).json()).categories.length, 2);
  const unknown = f.terminal(['kenotex', 'enable', '--category', 'nope', '--account', 'work']);
  assert.equal(await unknown.exit, 2);
  assert.match(unknown.output(), /cat-default-work \(Work\)/);
  const enabled = f.terminal(enable);
  assert.equal(await enabled.exit, 0);
  assert.match(enabled.output(), /Kenotex: production/);
  assert.equal((await f.cli(['kenotex', 'propose', '1', '--kind', 'event', '--title', 'x'])).code, 2);
  const { id } = (await f.ok(['kenotex', 'propose', '1', '--title', 'Pay', '--deadline', new Date().toISOString().slice(0, 10), '--json'])).json();
  const asked = f.terminal(['approval', 'approve', id]);
  const [, hash] = await asked.waitFor(/Hash: ([0-9a-f]{64})/);
  await asked.waitFor(/to stop: /);
  asked.type(`${hash!.slice(0, 6)}\r`);
  assert.equal(await asked.exit, 0, asked.output());
  assert.equal(kenotex.requests.filter(({ method }) => method === 'POST').length, 1);
  await f.ok(['kenotex', 'disable']);
  await f.ok(['daemon', 'install']);
  assert.ok(readFileSync(join(f.env.MAILTRIX_LAUNCH_AGENTS_DIR, 'com.mailtrix.daemon.plist'), 'utf8').includes(f.env.MAILTRIX_KENOTEX_DIR));
});
