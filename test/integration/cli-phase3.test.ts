import assert from 'node:assert/strict';
import test from 'node:test';
import { CLI_RESULT_SCHEMAS, WRITE_TOOL_SCHEMAS, draftSchema } from '../../src/domain/contracts/write-schemas.ts';
import { TOOL_SCHEMAS, errorResultSchema } from '../../src/domain/contracts/schemas.ts';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { FakeKenotex } from '../support/fake-kenotex.ts';
import { cliTerminal } from '../support/terminal.ts';
import { NOT_MACOS, runCli, tempKeychain } from '../support/system.ts';
import { bounded, outgoing, writeRig } from './write-harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';

test('CLI-05 write CLI parses frozen JSON, preserves existing commands and reports usage and not found', bounded, async (t) => {
  const r = await writeRig(t);
  const env = isolatedEnv(r.home);
  async function invoke(args: string[], status = 0, stdin?: string): Promise<unknown> {
    const result = await runCli(env, [...args, '--json'], stdin === undefined ? {} : { stdin });
    assert.equal(result.code, status, result.stderr);
    if (status === 0) return JSON.parse(result.stdout);
    return errorResultSchema.parse(JSON.parse(result.stderr)).error.code;
  }
  TOOL_SCHEMAS.list_accounts.result.parse(await invoke(['account', 'list']));
  TOOL_SCHEMAS.list_rules.result.parse(await invoke(['rule', 'list']));
  const status = CLI_RESULT_SCHEMAS['kenotex status'].parse(await invoke(['kenotex', 'status']));
  assert.equal(status.enabled, false);
  const made = await invoke(['draft', 'create', '--account', r.account.id, '--kind', 'new',
    '--to', outgoing.to[0]!, '--subject', outgoing.subject, '--body-stdin'], 0, outgoing.body) as { ok: boolean; id: string };
  assert.deepEqual(made, { ok: true, id: made.id });
  const draft = draftSchema.parse(await invoke(['draft', 'show', made.id]));
  assert.deepEqual([draft.id, draft.state], [made.id, 'ready']);
  const listed = WRITE_TOOL_SCHEMAS.list_drafts.result.parse(await invoke(['draft', 'list']));
  assert.equal(listed.drafts[0]?.id, draft.id);
  await invoke(['draft', 'update', draft.id, '--body-stdin'], 0, 'Changed');
  assert.equal(draftSchema.parse(await invoke(['draft', 'show', draft.id])).revision, 2);
  await invoke(['draft', 'discard', draft.id]);
  assert.equal(await invoke(['draft', 'show', 'no-such-draft'], 3), 'not_found');
  assert.equal(await invoke(['draft', 'create', '--account', r.account.id, '--kind', 'typo'], 2), 'invalid_input');
  assert.equal(await invoke(['account', 'set-write-policy', r.account.id, 'gated_send'], 2), 'invalid_input');
  assert.ok(CLI_RESULT_SCHEMAS['audit verify'].parse(await invoke(['audit', 'verify'])).ok);
  CLI_RESULT_SCHEMAS['audit list'].parse(await invoke(['audit', 'list', '--limit', '2']));
});

test('CLI-05 CLI requests, approvals, SMTP configuration and Kenotex commands act with the expected exit codes', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const keychain = tempKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain });
  const r = await writeRig(t, { startMs: Date.now(), services: { credentials }, engine: { credentials } });
  const source = await r.receive();
  const fake = await FakeKenotex.start(r.kenotexDir);
  t.after(() => fake.stop());
  const env = { ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: keychain };
  const id = r.account.id;
  async function invoke(args: string[], status = 0, stdin?: string) {
    const options = stdin === undefined ? {} : { stdin };
    const result = await runCli(env, [...args, '--json'], options);
    assert.equal(result.code, status, result.stderr);
    return JSON.parse(status === 0 ? result.stdout : result.stderr) as Record<string, unknown>;
  }
  const smtp = await r.smtp();
  const pem = join(r.kenotexDir, 'smtp-cert.pem');
  writeFileSync(pem, r.cert.cert, { mode: 0o600 });
  await invoke(['account', 'set-smtp', id, '--host', smtp.host, '--port', String(smtp.port), '--trust-cert', pem]);
  assert.equal(r.services.accounts.writeSettings(id).smtp?.port, smtp.port);
  const setting = cliTerminal(t, env, ['account', 'set-write-policy', id, 'gated_send', '--json']);
  await setting.waitFor(/confirm: /);
  setting.type(id + '\r');
  assert.equal(await setting.exit, 0, setting.output());
  assert.equal(r.services.accounts.writeSettings(id).policy, 'gated_send');
  const wrongSmtp = await invoke(['account', 'set-smtp', id, '--host', smtp.host, '--port', '0', '--trust-cert', pem], 2);
  assert.equal(errorResultSchema.parse(wrongSmtp).error.code, 'invalid_input');
  await invoke(['account', 'set-folder', id, 'junk', r.folders.junk]);
  const draft = await invoke(['draft', 'create', '--account', id, '--kind', 'new', '--to', 'alice@example.test',
    '--subject', 'CLI draft', '--body-stdin'], 0, 'CLI text') as { ok: boolean; id: string };
  await invoke(['draft', 'save', draft.id]);
  const requests = [];
  for (const args of [
    ['draft', 'send', draft.id],
    ['mail', 'label', source.id, 'Later'], ['mail', 'archive', source.id],
    ['mail', 'quarantine', source.id], ['mail', 'delete', source.id, '--permanent'],
  ]) {
    const made = await invoke(args);
    assert.equal(made.ok, true);
    assert.equal(typeof made.id, 'string');
    requests.push(String(made.id));
    const preview = CLI_RESULT_SCHEMAS['approval show'].parse(await invoke(['approval', 'show', String(made.id)]));
    assert.equal(preview.state, 'pending');
    assert.equal(preview.id, made.id);
    await invoke(['approval', 'reject', String(made.id)]);
  }
  const history = WRITE_TOOL_SCHEMAS.list_approvals.result.parse(await invoke(['approval', 'list', '--all']));
  for (const request of requests) assert.ok(history.approvals.some(({ id, state }) => id === request && state === 'rejected'));
  assert.equal(smtp.count('MAIL'), 0);
  assert.deepEqual(r.changes(), []);
  const categories = CLI_RESULT_SCHEMAS['kenotex categories'].parse(await invoke(['kenotex', 'categories']));
  assert.deepEqual(categories.categories, fake.categories);
  const category = categories.categories[0]!;
  const piped = await invoke(['kenotex', 'enable', '--category', category.id, '--account', id], 2);
  assert.equal(errorResultSchema.parse(piped).error.code, 'invalid_input');
  const terminal = cliTerminal(t, env, ['kenotex', 'enable', '--category', category.id, '--account', id]);
  assert.equal(await terminal.exit, 0, terminal.output());
  assert.ok(terminal.output().includes(fake.identity));
  const proposal = await invoke(['kenotex', 'propose', source.id, '--title', 'CLI todo']);
  assert.deepEqual(proposal, { ok: true, id: proposal.id });
  assert.equal(CLI_RESULT_SCHEMAS['approval show'].parse(await invoke(['approval', 'show', String(proposal.id)])).action, 'kenotex_todo');
  await invoke(['kenotex', 'disable']);
  const send = await invoke(['draft', 'send', draft.id]);
  const preview = CLI_RESULT_SCHEMAS['approval show'].parse(await invoke(['approval', 'show', String(send.id)]));
  const outfile = join(r.kenotexDir, 'approve.json');
  const approve = cliTerminal(t, env, ['approval', 'approve', String(send.id), '--json'], { stdout: outfile });
  await approve.waitFor(new RegExp(preview.payload_sha256));
  approve.type(preview.payload_sha256.slice(0, 6) + '\r');
  assert.equal(await approve.exit, 0, approve.output());
  assert.equal(CLI_RESULT_SCHEMAS['approval approve'].parse(JSON.parse(readFileSync(outfile, 'utf8'))).id, send.id);
  assert.equal(smtp.deliveries.length, 1);
  assert.equal(CLI_RESULT_SCHEMAS['kenotex status'].parse(await invoke(['kenotex', 'status'])).enabled, false);
  assert.equal(fake.items.length, 0);
});

test('CLI-05 new command groups reject unexpected options and missing objects with JSON exit codes', bounded, async (t) => {
  const r = await writeRig(t);
  const env = isolatedEnv(r.home);
  for (const args of [
    ['account', 'set-write-policy'], ['account', 'set-smtp'], ['account', 'set-folder'],
    ...['create', 'list', 'show', 'update', 'save', 'send', 'discard'].map((operation) => ['draft', operation]),
    ...['label', 'archive', 'quarantine', 'delete'].map((operation) => ['mail', operation]),
    ...['list', 'show', 'approve', 'reject'].map((operation) => ['approval', operation]),
    ['audit', 'list'], ['audit', 'verify'],
    ...['enable', 'disable', 'status', 'categories', 'propose'].map((operation) => ['kenotex', operation]),
  ]) {
    const result = await runCli(env, [...args, '--not-a-valid-option', '--json']);
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(errorResultSchema.parse(JSON.parse(result.stderr)).error.code, 'invalid_input');
  }
  for (const args of [
    ['draft', 'show', 'missing'], ['draft', 'discard', 'missing'],
    ['approval', 'show', 'missing'], ['approval', 'reject', 'missing'],
    ['mail', 'archive', '123456789'],
  ]) {
    const result = await runCli(env, [...args, '--json']);
    assert.equal(result.code, 3, args.join(' '));
    assert.equal(errorResultSchema.parse(JSON.parse(result.stderr)).error.code, 'not_found');
  }
});

test('CLI-05 audit verify exits 1 for a changed chained row, while JSON retains the verification shape', bounded, async (t) => {
  const r = await writeRig(t);
  await r.services.drafts.create(outgoing);
  const env = isolatedEnv(r.home);
  const before = await runCli(env, ['audit', 'verify', '--json']);
  assert.equal(before.code, 0, before.stderr);
  const verified = CLI_RESULT_SCHEMAS['audit verify'].parse(JSON.parse(before.stdout));
  assert.ok(verified.ok && verified.covered_through);
  const { sql } = await import('./write-harness.ts');
  using db = sql(r.home);
  db.exec('DROP TRIGGER audit_log_no_update');
  db.prepare("UPDATE audit_log SET detail_json = ? WHERE id = ?").run('{"fixture_changed":true}', Number(verified.covered_through));
  const after = await runCli(env, ['audit', 'verify', '--json']);
  assert.equal(after.code, 1);
  const broken = CLI_RESULT_SCHEMAS['audit verify'].parse(JSON.parse(after.stdout || after.stderr));
  assert.equal(broken.ok, false);
  assert.equal(broken.broken_at, verified.covered_through);
});
