import assert from 'node:assert/strict';
import test from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { Args } from '../../src/cli/args.ts';
import { showLogin } from '../../src/cli/login-prompt.ts';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { FakeClock, MockHttpServer } from '../support/fakes.ts';
import { cliEnv, NOT_MACOS, runCli } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';

const gmail = ['account', 'add', '--provider', 'gmail', '--id', 'g', '--address', 'a@b.test', '--client-id', 'client'];
const outlook = ['account', 'add', '--provider', 'outlook', '--id', 'o', '--address', 'a@b.test', '--client-id', 'client'];

test('usage errors come before any prompt, login or request, and repeat no value', async (t) => {
  const env = cliEnv(t);
  const hook = ['channel', 'add', '--id', 'h', '--kind', 'webhook', '--secrets-stdin'];
  const cases: string[][] = [
    ['account', 'add', '--provider', 'hunter2', '--id', 'x', '--address', 'a@b.test'], [...gmail, '--host', 'hunter2.test'], [...gmail, '--password-stdin'], [...gmail, '--device-code'], [...gmail, '--tenant', 'common'],
    [...gmail, '--client-secret-stdin', '--no-client-secret'], [...outlook, '--no-client-secret'], [...outlook, '--device-code', '--no-browser'], [...outlook, '--tenant', 'hunter2/../x'],
    ['account', 'add', '--id', 'x', '--address', 'a@b.test', '--host', 'h.test', '--client-id', 'hunter2'], [...gmail, '--client-secret', 'hunter2'], [...gmail, '--client-secret=hunter2'],
    [...hook, '--webhook-url', 'https://hunter2.test'], [...hook, '--signing-secret=hunter2'], ['channel', 'add', '--bot-token', 'hunter2'],
    ['channel', 'add', '--id', 'h', '--kind', 'webhook'], ['channel', 'add', '--id', 'native', '--kind', 'webhook', '--secrets-stdin'], ['channel', 'add', '--id', 't', '--kind', 'telegram', '--secrets-stdin'],
    [...hook, '--content', 'full'], [...hook, '--account', 'a', '--all-accounts'], ['channel', 'update', 'native'], ['channel', 'update', 'native', '--content', 'full'], ['channel', 'test', 'native'], ['channel', 'remove', 'native'],
    ['section', 'add', '--id', 'none', '--title', 'x'], ['section', 'add', '--id', 'x'], ['subscriptions', '--limit', '0'],
  ];
  // A process each, so not all at once.
  for (let start = 0; start < cases.length; start += 8) {
    await Promise.all(cases.slice(start, start + 8).map(async (args) => {
      const { code, stdout, stderr } = await runCli(env, args, { stdin: '{"url":"hunter2"' });
      assert.equal(code, 2, `${args.join(' ')}: ${stderr}`);
      assert.doesNotMatch(stdout + stderr, /hunter2/);
    }));
  }
  const refused = await runCli(env, [...gmail, '--client-secret', 'hunter2']);
  assert.match(refused.stderr, /secrets are not accepted as arguments/);
});

test('a negative number is the value of the option before it', () => {
  const options = { 'chat-id': { type: 'string' }, flag: { type: 'boolean' } } as const;
  assert.equal(new Args(['--chat-id', '-100123'], options).text('chat-id'), '-100123');
  assert.throws(() => new Args(['--flag', '-1'], options), (e: MailtrixError) => e.code === 'invalid_input');
  assert.equal(new Args(['--', '-5'], options, ['<n>']).positional(0), '-5');
});

test('what the user must copy is a line of its own', () => {
  const lines: string[] = [];
  const opened: string[] = [];
  const write = (line: string) => { lines.push(line); };
  showLogin({ kind: 'url', url: 'https://login.test/?a=1' }, { write, open: (url) => { opened.push(url); } });
  showLogin({ kind: 'url', url: 'https://login.test/?a=2' }, { write, open: null });
  showLogin({ kind: 'device_code', userCode: 'ABCD-1234', verificationUri: 'https://microsoft.com/devicelogin', expiresAt: new Date(0) }, { write, open: () => assert.fail() });
  for (const line of ['https://login.test/?a=1', 'https://login.test/?a=2', 'https://microsoft.com/devicelogin', 'ABCD-1234']) assert.ok(lines.includes(line), line);
  assert.deepEqual(opened, ['https://login.test/?a=1']);
});

test('channels and sections from the command line', { skip: NOT_MACOS }, async (t) => {
  const env = cliEnv(t);
  const cli = (args: string[], stdin?: string) => runCli(env, args, stdin === undefined ? {} : { stdin });
  const ok = async (args: string[], stdin?: string) => {
    const result = await cli([...args, '--json'], stdin);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const server = await MockHttpServer.start();
  t.after(() => server.stop());
  server.reply = () => ({ status: 200 });
  const secrets = JSON.stringify({ url: `${server.url}/canary-path`, secret: 'canary-signing' });

  assert.equal((await cli(['channel', 'add', '--id', 'hook', '--kind', 'webhook', '--secrets-stdin'], secrets)).code, 2);
  assert.deepEqual(await ok(['channel', 'add', '--id', 'hook', '--kind', 'webhook', '--allow-local-network', '--secrets-stdin'], `${secrets}\n`), { ok: true, id: 'hook' });
  assert.deepEqual(await ok(['channel', 'add', '--id', 'chat', '--kind', 'telegram', '--chat-id', '-100123', '--secrets-stdin'], '{"token":"123456:canary_token_abcdef"}'), { ok: true, id: 'chat' });
  await ok(['channel', 'update', 'hook', '--content', 'full', '--all-accounts', '--min-severity', 'urgent']);
  await ok(['channel', 'disable', 'chat']);
  assert.deepEqual((await ok(['channel', 'list'])).channels, [
    { id: 'chat', kind: 'telegram', enabled: false, min_severity: 'important', content: 'minimal', accounts: null, host: null },
    { id: 'hook', kind: 'webhook', enabled: true, min_severity: 'urgent', content: 'full', accounts: null, host: '127.0.0.1' },
    { id: 'native', kind: 'native', enabled: true, min_severity: 'important', content: 'full', accounts: null, host: null },
  ]);
  await ok(['channel', 'test', 'hook']);
  const { kind, account_id: account } = JSON.parse(server.requests[0]!.body);
  assert.deepEqual([kind, account], ['system', null]);
  server.reply = () => ({ status: 410, body: 'echo canary-path' });
  const refused = await cli(['channel', 'test', 'hook', '--json']);
  assert.deepEqual([refused.code, JSON.parse(refused.stderr).error.code], [1, 'channel_rejected']);
  assert.doesNotMatch(refused.stderr, /canary/);
  assert.equal((await cli(['channel', 'test', 'nope'])).code, 3);
  assert.match((await cli(['doctor'])).stdout, /ok +keychain: unlocked; 2 items readable/);

  const db = openDatabase(env.MAILTRIX_HOME, 'readwrite');
  // Only the row matters here, not the account that it belongs to.
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO notifications (dedup_key, kind, severity, account_id, channel, state, reason, created_at) VALUES ('x', 'system', 'important', 'a', 'hook', 'failed', 'channel_rejected', 9e12)");
  db.close();
  const doctor = await cli(['doctor', '--json']);
  assert.deepEqual([doctor.code, JSON.parse(doctor.stdout).checks.find((c: { name: string }) => c.name === 'channel hook').ok], [1, false]);
  for (const id of ['hook', 'chat']) await ok(['channel', 'remove', id]);
  assert.equal((await cli(['doctor'])).code, 0);
  // Nothing is stored any more, but the next login could not be stored either.
  const lost = await runCli({ ...env, MAILTRIX_KEYCHAIN: `${env.MAILTRIX_KEYCHAIN}.missing` }, ['doctor']);
  assert.equal(lost.code, 1);
  assert.match(lost.stdout, /PROBLEM +keychain/);

  assert.deepEqual(await ok(['section', 'add', '--id', 'news', '--title', 'News']), { ok: true, id: 'news' });
  assert.equal((await cli(['section', 'add', '--id', 'news', '--title', 'News'])).code, 1);
  await ok(['section', 'rename', 'news', 'Daily']);
  assert.deepEqual(await ok(['section', 'list']), {
    sections: [{ id: 'news', title: 'Daily', position: 1, subscription_count: 0, unread_count: 0 }], unsorted: { subscription_count: 0, unread_count: 0 },
  });
  assert.deepEqual(await ok(['subscriptions', '--section', 'news']), { subscriptions: [], next_cursor: null });
  assert.deepEqual((await ok(['digest', '--section', 'none'])).subscriptions, []);
  assert.deepEqual([(await cli(['section', 'assign', '1', 'news'])).code, (await cli(['digest', '--section', 'nope'])).code], [3, 3]);
  await ok(['section', 'remove', 'news']);
});

test('an OAuth account on the command line', { skip: NOT_MACOS }, async (t) => {
  const env = cliEnv(t);
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const { address } = await FakeGmail.start(net, oauth, clock);
  const services = createServices({ home: env.MAILTRIX_HOME, clock, http: net.transport, credentials: createKeychainStore({ keychainPath: env.MAILTRIX_KEYCHAIN }) });
  t.after(() => services.close());
  await services.accounts.addOAuth({ id: 'g', provider: 'gmail', address, clientId: 'client' }, {
    method: 'loopback', clientSecret: async () => new Secret(oauth.clientSecret!), prompt: (prompt) => { if (prompt.kind === 'url') void oauth.browse(prompt.url); },
  });
  const [doctor, list, password, device, taken] = await Promise.all([
    runCli(env, ['doctor']), runCli(env, ['account', 'list', '--json']), runCli(env, ['account', 'set-password', 'g', '--password-stdin'], { stdin: 'x' }),
    runCli(env, ['account', 'reauth', 'g', '--device-code']), runCli(env, [...gmail, '--client-secret-stdin', '--no-browser'], { stdin: 'x' }),
  ]);
  assert.match(doctor.stdout, /ok +keychain: unlocked; 1 items readable/);
  assert.equal(JSON.parse(list.stdout).accounts[0].provider, 'gmail');
  assert.equal(password.code, 2);
  assert.match(password.stderr, /account reauth g/);
  assert.equal(device.code, 2);
  assert.deepEqual([taken.code, /conflict/.test(taken.stderr)], [1, true]);
});
