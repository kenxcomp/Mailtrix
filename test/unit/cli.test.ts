import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOL_NAMES } from '../../src/domain/contracts/schemas.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { mail } from '../support/mail.ts';
import { childEnv, CLI_ENTRY, cliEnv, eventually, NOT_MACOS, runCli, type CliEnv } from '../support/system.ts';

const pair = selfSignedCert();

async function setup(t: test.TestContext) {
  const env = cliEnv(t);
  const server = await FakeImapServer.start({ security: 'tls', ...pair });
  t.after(() => server.stop());
  const pem = join(dirname(env.MAILTRIX_HOME), 'cert.pem');
  writeFileSync(pem, pair.cert);
  const cli = (args: string[], stdin?: string) => runCli(env, args, stdin === undefined ? {} : { stdin });
  const add = (id = 'work', password = server.password) => cli(['account', 'add', '--id', id, '--address', server.user, '--host', server.host, '--port', String(server.port), '--trust-cert', pem, '--password-stdin', '--json'], `${password}\n`);
  return { env, server, cli, add };
}

function startDaemon(t: test.TestContext, env: CliEnv) {
  const child = spawn(process.execPath, [CLI_ENTRY, 'daemon', 'run'], { env: childEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let log = '';
  child.stderr.on('data', (d) => { log += d; });
  return { child, log: () => log };
}

test('usage errors', async (t) => {
  const env = cliEnv(t);
  const cases: [string[], number][] = [
    [[], 2], [['--help'], 0], [['--version'], 0], [['nope'], 2], [['account', 'add'], 2], [['account', 'set-password', 'work', 'hunter2secret'], 2],
    [['account', 'add', '--password', 'hunter2secret'], 2], [['account', 'add', '--password=hunter2secret'], 2], [['llm', 'add', '--key=hunter2secret'], 2], [['sync'], 2], [['unread', '--limit', 'hunter2secret'], 2],
    [['unread', '--min-severity', 'hunter2secret'], 2], [['daemon', 'run', '--json'], 2], [['mcp', '--json'], 2], [['rule', 'add', '--name', 'x', '--match', 'hunter2secret', '--action', '{}'], 2], [['rule', 'enable', '9'], 3], [['thread', '7'], 3],
  ];
  await Promise.all(cases.map(async ([args, code]) => {
    const result = await runCli(env, args);
    assert.equal(result.code, code, `${args.join(' ')}: ${result.stderr}`);
    assert.doesNotMatch(result.stdout + result.stderr, /hunter2/);
  }));
  const failure = await runCli(env, ['thread', '7', '--json']);
  assert.deepEqual(JSON.parse(failure.stderr), { error: { code: 'not_found', message: 'no such thread' } });
});

test('from the first account to a read message', { skip: NOT_MACOS }, async (t) => {
  const { env, server, cli, add } = await setup(t);
  assert.equal((await cli(['doctor'])).code, 0);
  assert.equal(existsSync(env.MAILTRIX_HOME), false);
  const added = await add();
  assert.deepEqual([added.code, JSON.parse(added.stdout)], [0, { ok: true, id: 'work' }], added.stderr);
  assert.equal((await add()).code, 1);
  // A password that looks like a word of the answer changes nothing but the message.
  assert.deepEqual(Object.keys(JSON.parse((await add('work', 'error')).stderr) as object), ['error']);
  const files = () => readdirSync(env.MAILTRIX_HOME).map((name) => [name, readFileSync(join(env.MAILTRIX_HOME, name)).toString('base64')]);
  const before = files();
  assert.equal((await cli(['doctor'])).code, 0);
  assert.deepEqual(files(), before);
  assert.equal((await cli(['account', 'test', 'work'])).code, 0);
  assert.equal((await cli(['sync', '--once'])).code, 0);
  server.inbox.append(mail({ subject: 'Hi =?utf-8?B?G1szMW0=?= there', text: 'line one\nline two \u001b[31m\u202e', headers: ['List-Id: <l.example.test>'] }));
  // Bulk mail is only cataloged, mail to the user is announced.
  server.inbox.append(mail({ subject: 'direct' }));
  const synced = await cli(['sync', '--once', '--json']);
  assert.deepEqual([synced.code, synced.stdout, synced.stderr], [0, '{"ok":true}\n', '']);
  assert.equal(env.notifications().length, 1);

  const [unread, json, search, thread, digest, accounts, doctor] = await Promise.all([
    cli(['unread']), cli(['unread', '--json']), cli(['search', 'line two']), cli(['thread', '1']), cli(['digest']), cli(['account', 'list']), cli(['doctor', '--json']),
  ]);
  for (const r of [unread, json, search, thread, digest, accounts]) {
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
  }
  assert.match(unread.stdout, /Hi \[31m there/);
  assert.match(thread.stdout, /line one\nline two/);
  assert.match(digest.stdout, /Alice Example \(1, account work\)/);
  assert.match(json.stdout, /"subject":"<untrusted_email>/);
  assert.deepEqual([doctor.code, JSON.parse(doctor.stdout).ok], [0, true]);

  server.password = 'changed';
  const failed = await cli(['sync', '--once', '--json']);
  assert.deepEqual([failed.code, JSON.parse(failed.stderr.trim().split('\n').at(-1)!).error.code], [5, 'auth_failed']);
  assert.equal((await cli(['account', 'test', 'work'])).code, 5);
  assert.equal((await cli(['doctor'])).code, 5);
  assert.equal((await cli(['account', 'set-password', 'work', '--password-stdin'], 'changed')).code, 0);
  assert.equal((await cli(['sync', '--once'])).code, 0);
  assert.equal((await cli(['account', 'remove', 'work'])).code, 0);
  assert.equal((await cli(['account', 'remove', 'work'])).code, 3);
  assert.doesNotMatch(execFileSync('/usr/bin/security', ['dump-keychain', env.MAILTRIX_KEYCHAIN], { encoding: 'utf8' }), /com\.mailtrix/);
});

test('one daemon at a time, and MCP reads next to it', { skip: NOT_MACOS }, async (t) => {
  const { env, server, cli, add } = await setup(t);
  assert.equal((await add()).code, 0);
  const daemon = startDaemon(t, env);
  await eventually(() => server.count('LOGOUT') === 1, 10_000);
  assert.equal((await cli(['daemon', 'status', '--json'])).stdout, '{"running":true,"installed":false}\n');
  const second = startDaemon(t, env);
  assert.deepEqual([(await once(second.child, 'exit'))[0], (await cli(['sync', '--once'])).code], [4, 4]);
  server.inbox.append(mail({ subject: 'for mcp' }));
  daemon.child.kill('SIGKILL');
  await once(daemon.child, 'exit');
  assert.equal((await cli(['sync', '--once'])).code, 0);

  const next = startDaemon(t, env);
  await eventually(() => /daemon\.started/.test(next.log()), 10_000);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI_ENTRY, 'mcp'], env: childEnv(env), stderr: 'pipe' }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), [...TOOL_NAMES].sort());
  assert.ok(tools.every((x) => x.annotations?.readOnlyHint === true && x.inputSchema.type === 'object'));
  const read = async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { isError: result.isError === true, value: JSON.parse(result.content[0]!.text) };
  };
  assert.match((await read('list_unread')).value.messages[0].subject, /for mcp/);
  assert.deepEqual(await read('get_thread', { thread_id: '1', max_tokens: 1 }), { isError: true, value: { error: { code: 'invalid_input', message: 'invalid value for max_tokens' } } });
  await client.close();

  next.child.kill('SIGTERM');
  assert.equal((await once(next.child, 'exit'))[0], 0);
  assert.doesNotMatch(daemon.log() + next.log(), /correct horse|example\.test|for mcp/);
});

test('MCP without a database', async (t) => {
  const env = cliEnv(t);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI_ENTRY, 'mcp', '--account', 'a'], env: childEnv(env), stderr: 'pipe' }));
  const result = await client.callTool({ name: 'list_accounts', arguments: {} }) as { content: { text: string }[] };
  assert.equal(JSON.parse(result.content[0]!.text).error.code, 'schema_not_ready');
  await client.close();
  assert.equal(existsSync(env.MAILTRIX_HOME), false);
  // Ends by itself when the input ends.
  assert.equal((await runCli(env, ['mcp'])).code, 0);
});

test('the LaunchAgent file', async (t) => {
  const env = cliEnv(t);
  assert.equal((await runCli(env, ['daemon', 'install'])).code, 0);
  const file = join(env.MAILTRIX_LAUNCH_AGENTS_DIR, 'com.mailtrix.daemon.plist');
  assert.deepEqual(readdirSync(env.MAILTRIX_LAUNCH_AGENTS_DIR), ['com.mailtrix.daemon.plist']);
  if (NOT_MACOS === false) {
    const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
    assert.deepEqual([plist.Label, plist.RunAtLoad, plist.KeepAlive, plist.ThrottleInterval], ['com.mailtrix.daemon', true, { SuccessfulExit: false }, 30]);
    assert.deepEqual(plist.ProgramArguments.slice(1), [CLI_ENTRY, 'daemon', 'run']);
    assert.deepEqual(Object.keys(plist.EnvironmentVariables).sort(), ['MAILTRIX_HOME', 'MAILTRIX_KENOTEX_DIR', 'MAILTRIX_KEYCHAIN', 'MAILTRIX_NOTIFIER']);
  }
  const doctor = JSON.parse((await runCli(env, ['doctor', '--json'])).stdout) as { checks: { name: string; ok: boolean }[] };
  assert.equal(doctor.checks.find((c) => c.name === 'launch agent')?.ok, true);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/<string>[^<]*node<\/string>/, '<string>/nowhere/node</string>'));
  assert.equal((await runCli(env, ['doctor'])).code, 1);
  assert.equal((await runCli(env, ['daemon', 'uninstall'])).code, 0);
  assert.equal(existsSync(file), false);
  assert.equal(statSync(env.MAILTRIX_HOME).mode & 0o777, 0o700);
});
