import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { cliEnv, NOT_MACOS, runCli, tempDir } from '../support/system.ts';
import { bounded } from './harness.ts';

test('CLI-04 lists and edits digest sections and keeps Phase 1 command lines', bounded, async (t) => {
  const root = tempDir(t);
  const env = { MAILTRIX_HOME: join(root, 'home'), MAILTRIX_KEYCHAIN: join(root, 'absent-keychain'),
    MAILTRIX_NOTIFIER: 'none', MAILTRIX_LAUNCH_AGENTS_DIR: join(root, 'agents') };
  const invoke = (args: string[]) => runCli(env, [...args, '--json'], { timeoutMs: 5000 });
  for (const [args, code] of [
    [['account', 'list'], 0],
    [['pref', 'add', 'Phase One Preference'], 0],
    [['section', 'add', '--id', 'reading', '--title', 'Reading', '--position', '8'], 0],
    [['section', 'rename', 'reading', 'Reread'], 0],
    [['section', 'rename', 'unknown', 'Unknown'], 3],
  ] as const) {
    const result = await invoke([...args]);
    assert.equal(result.code, code, result.stderr);
  }
  const sections = await invoke(['section', 'list']);
  assert.equal(sections.code, 0, sections.stderr);
  assert.deepEqual(JSON.parse(sections.stdout), {
    sections: [{ id: 'reading', title: 'Reread', position: 8, subscription_count: 0, unread_count: 0 }],
    unsorted: { subscription_count: 0, unread_count: 0 },
  });
  assert.equal((await invoke(['section', 'remove', 'reading'])).code, 0);
});

test('CLI-04 rejects secret arguments and incompatible account and channel options', bounded, async (t) => {
  const root = tempDir(t);
  const env = { MAILTRIX_HOME: join(root, 'home'), MAILTRIX_KEYCHAIN: join(root, 'absent-keychain'),
    MAILTRIX_NOTIFIER: 'none', MAILTRIX_LAUNCH_AGENTS_DIR: join(root, 'agents') };
  const gmail = ['account', 'add', '--provider', 'gmail', '--id', 'g', '--address', 'user@gmail.test', '--client-id', 'fixture', '--no-browser'];
  const hook = ['channel', 'add', '--id', 'hook', '--kind', 'webhook'];
  const canary = 'secret-argument-canary';
  for (const args of [
    [...gmail, '--client-secret', canary], [...gmail, '--host', '127.0.0.1'],
    [...hook, '--webhook-url', canary], [...hook, '--signing-secret', canary], [...hook, '--bot-token', canary],
    [...hook, '--content', 'full', '--secrets-stdin'], ['channel', 'remove', 'native'],
  ]) {
    const result = await runCli(env, [...args, '--json'], {
      timeoutMs: 5000, stdin: JSON.stringify({ url: 'https://hooks.example.test/fixture' }),
    });
    assert.equal(result.code, 2, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-argument-canary/);
  }
  const listed = await runCli(env, ['channel', 'list', '--json'], { timeoutMs: 5000 });
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), {
    channels: [{ id: 'native', kind: 'native', enabled: true, min_severity: 'important', content: 'full', accounts: null, host: null }],
  });
});

test('CLI-04 manages an outbound channel with a secret supplied only on stdin', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const env = cliEnv(t);
  const stdin = JSON.stringify({ url: 'https://hooks.example.test/secret-path-canary', secret: 'signing-key-canary' });
  for (const args of [
    ['channel', 'add', '--kind', 'webhook', '--id', 'hook', '--secrets-stdin'],
    ['channel', 'update', 'hook', '--content', 'metadata', '--all-accounts'],
    ['channel', 'disable', 'hook'], ['channel', 'enable', 'hook'],
  ]) {
    const result = await runCli(env, [...args, '--json'], { stdin, timeoutMs: 5000 });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-path-canary|signing-key-canary/);
  }
  const result = await runCli(env, ['channel', 'list', '--json'], { timeoutMs: 5000 });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).channels.find(({ id }: { id: string }) => id === 'hook'),
    { id: 'hook', kind: 'webhook', enabled: true, min_severity: 'important', content: 'metadata', accounts: null, host: 'hooks.example.test' });
  assert.equal((await runCli(env, ['channel', 'remove', 'hook'], { timeoutMs: 5000 })).code, 0);
  assert.equal((await runCli(env, ['channel', 'remove', 'hook'], { timeoutMs: 5000 })).code, 3);
});
