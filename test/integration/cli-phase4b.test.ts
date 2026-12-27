import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CHAT_RESULT_SCHEMAS } from '../../src/domain/contracts/chat-schemas.ts';
import { EXIT_CODES } from '../../src/domain/contracts/enums.ts';
import { CHAT_TELEGRAM_TOKEN } from '../support/fake-telegram.ts';
import { childEnv, CLI_ENTRY, tempDir, type CliResult } from '../support/system.ts';
import { chatRig, chatTimeout } from './chat-harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';

test('CLI-07 chat administration, request and category commands round-trip through the CLI', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const source = await r.receive({ subject: 'CLI move fixture' });
  await r.policy('triage_actions');
  const root = tempDir(t);
  const credentialPath = join(root, 'credentials.json');
  writeFileSync(credentialPath, '{}', { mode: 0o600 });
  const keychain = new URL('../../src/credentials/keychain.ts', import.meta.url).href;
  const http = new URL('../../src/app/http.ts', import.meta.url).href;
  const error = new URL('../../src/domain/errors.ts', import.meta.url).href;
  const secret = new URL('../../src/domain/secret.ts', import.meta.url).href;
  const url = (source: string) => 'data:text/javascript,' + encodeURIComponent(source);
  // Keep command parsing, stdout and services real. The child gets an isolated
  // credential store and routes the vendor origin to the existing loopback fake.
  const injectedKeychain = url(`
    import { readFileSync, writeFileSync } from 'node:fs';
    import { Secret } from ${JSON.stringify(secret)};
    import { MailtrixError } from ${JSON.stringify(error)};
    export { assertStorable } from ${JSON.stringify(keychain + '?original')};
    export async function keychainState() { return 'unlocked'; }
    const path = ${JSON.stringify(credentialPath)};
    const read = () => JSON.parse(readFileSync(path, 'utf8'));
    const write = (items) => writeFileSync(path, JSON.stringify(items));
    export function createKeychainStore() {
      return {
        async set(ref, secret) { write({ ...read(), [ref]: secret.reveal() }); },
        async setParts(parts) { write({ ...read(), ...Object.fromEntries(parts.map(({ ref, secret }) => [ref, secret.reveal()])) }); },
        async get(ref) {
          const value = read()[ref];
          if (value === undefined) throw new MailtrixError('credential_missing', 'fixture item is missing');
          return new Secret(value);
        },
        async delete(ref) { const items = read(); delete items[ref]; write(items); }
      };
    }
  `);
  const injectedHttp = url(`
    import { createHttpTransport as original } from ${JSON.stringify(http + '?original')};
    export function createHttpTransport(options) {
      const transport = original(options);
      return (request, signal) => {
        const target = new URL(request.url);
        if (target.origin !== 'https://api.telegram.org') throw Error('unexpected CLI fixture destination');
        const { guard, ...rest } = request;
        return transport({ ...rest, url: ${JSON.stringify(r.telegram.host.address)} + target.pathname + target.search, direct: true }, signal);
      };
    }
  `);
  const preload = url(`
    import { registerHooks } from 'node:module';
    const replacements = new Map(${JSON.stringify([[keychain, injectedKeychain], [http, injectedHttp]])});
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      const replacement = replacements.get(result.url);
      return replacement === undefined ? result : { url: replacement, shortCircuit: true };
    } });
  `);
  async function call(args: string[], expected: number, stdin = '') {
    const result = await new Promise<CliResult>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', preload, CLI_ENTRY, ...args, '--json'],
        { env: childEnv(isolatedEnv(r.home)), stdio: 'pipe', timeout: 30_000 });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    });
    assert.ok(![result.stdout, result.stderr].some((text) => text.includes(CHAT_TELEGRAM_TOKEN)), 'CLI exposed the fixture token');
    assert.equal(result.code, expected, result.stderr);
    return JSON.parse(result.stdout || result.stderr) as unknown;
  }
  const ok = EXIT_CODES.ok;
  const usage = EXIT_CODES.usage;
  const missing = EXIT_CODES.not_found;
  const add = ['chat', 'add', '--id', 'cli-fixture', '--kind', 'telegram', '--content', 'full', '--account', 'primary', '--secrets-stdin'];
  await call(add, ok, JSON.stringify({ token: CHAT_TELEGRAM_TOKEN }));
  const setup = CHAT_RESULT_SCHEMAS['chat list'].parse(await call(['chat', 'list'], ok));
  assert.equal(setup.bots[0]?.enabled, false);
  await call(['chat', 'enable', 'cli-fixture'], usage);
  await call(['chat', 'allow', 'cli-fixture', '--user', '42', '--chat', '42'], ok);
  await call(['chat', 'set', 'cli-fixture', '--content', 'metadata'], ok);
  await call(['chat', 'enable', 'cli-fixture'], ok);
  const options = CHAT_RESULT_SCHEMAS['chat list'].parse(await call(['chat', 'list'], ok));
  assert.equal(options.bots[0]?.content, 'metadata');
  assert.equal(options.bots[0]?.enabled, true);
  const senders = CHAT_RESULT_SCHEMAS['chat senders'].parse(await call(['chat', 'senders', 'cli-fixture'], ok));
  assert.deepEqual(senders.senders, []);
  const tested = CHAT_RESULT_SCHEMAS['chat test'].parse(await call(['chat', 'test', 'cli-fixture', '--send'], ok));
  assert.deepEqual(tested.sent_to, ['42']);
  await call(['chat', 'revoke', 'cli-fixture', '--user', '42'], ok);
  await call(['chat', 'disable', 'cli-fixture'], ok);
  await call(['chat', 'remove', 'cli-fixture'], ok);
  for (const name of ['set', 'allow', 'revoke', 'enable', 'disable', 'remove', 'senders', 'test']) {
    await call(['chat', name], usage);
  }
  await call(['chat', 'senders', 'missing'], missing);
  await call(['chat', 'test', 'missing'], missing);
  await call(['mail', 'move', source.id, 'Fixture Folder'], ok);
  await call(['mail', 'move', source.id], usage);
  await call(['mail', 'category', source.id, 'work'], ok);
  await call(['mail', 'category', source.id, 'invalid-category'], usage);
  assert.equal(r.rows("SELECT id FROM approval_requests WHERE action='move' AND actor='cli'").length, 1);
  assert.deepEqual(r.changes(), []);
});
