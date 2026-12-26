import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { Secret } from '../../src/domain/secret.ts';
import { lockableKeychain, ScriptedProbe } from '../support/lockable-keychain.ts';
import { NOT_MACOS, recordingWrapper, tempDir } from '../support/system.ts';
import { bounded, cycle, rig } from './harness.ts';

for (const condition of ['locked', 'missing', 'unreadable', 'error', 'hang'] as const) {
  test(`KEY-01 ${condition} prevents all item commands`, bounded, async (t) => {
    const path = join(tempDir(t), 'keychain');
    if (condition !== 'missing') writeFileSync(path, '', { mode: 0o600 });
    const command = recordingWrapper(t, '/usr/bin/false', 'exit 44');
    const probe = new ScriptedProbe();
    probe.answer = condition === 'unreadable' ? 'error' : condition;
    const store = createKeychainStore({
      keychainPath: path, securityPath: command.path, timeoutMs: 100,
      probe: condition === 'unreadable' ? async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); } : probe.probe,
    });
    await assert.rejects(store.get('some-ref'), { code: 'credential_unavailable' });
    await assert.rejects(store.set('some-ref', new Secret('fixture-secret')), { code: 'credential_unavailable' });
    await assert.rejects(store.delete('some-ref'), { code: 'credential_unavailable' });
    assert.deepEqual(command.calls(), []);
  });
}

test('KEY-01 a lock between set and verification prevents the second command', bounded, async (t) => {
  const path = join(tempDir(t), 'keychain');
  writeFileSync(path, '', { mode: 0o600 });
  const command = recordingWrapper(t, '/usr/bin/false', 'exit 0');
  const probe = new ScriptedProbe();
  probe.script.push('unlocked', 'locked');
  const store = createKeychainStore({ keychainPath: path, securityPath: command.path, probe: probe.probe });
  await assert.rejects(store.set('some-ref', new Secret('fixture-secret')), { code: 'credential_unavailable' });
  assert.deepEqual(probe.calls, [path, path]);
  assert.deepEqual(command.calls().map(({ argv }) => argv[0]), ['-i']);
});

test('KEY-01 a daemon retries a safely locked throwaway keychain and recovers after unlock', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const keychain = lockableKeychain(t);
  const r = await rig(t);
  const store = createKeychainStore({ keychainPath: keychain.path, securityPath: keychain.securityPath });
  const ref = r.services.accounts.list()[0]!.credentialRef;
  await store.set(ref, r.password);
  assert.ok((await store.get(ref)).reveal() === r.password.reveal());
  const count = keychain.itemCommands().length;
  keychain.lock();
  const engine = await r.engine({ credentials: store });
  await engine.runOnce({ force: true });
  assert.deepEqual(r.rows('SELECT state FROM account_status'), [{ state: 'credential_unavailable' }]);
  assert.equal(keychain.itemCommands().length, count);
  keychain.unlock();
  await r.clock.advance(60_000);
  await cycle(engine);
  assert.deepEqual(r.rows('SELECT state FROM account_status'), [{ state: 'ok' }]);
  assert.equal(r.notifier.delivered.length, 0);
});

test('KEY-02 default path is resolved by the tool and every item names that path explicitly', bounded, async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'fake-default');
  const wrapper = join(dir, 'security.mjs');
  const calls = join(dir, 'items.jsonl');
  writeFileSync(path, '');
  writeFileSync(wrapper, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'default-keychain') {
  console.log(JSON.stringify(${JSON.stringify(path)}));
} else {
  const input = readFileSync(0, 'utf8');
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv, input }) + '\\n');
  if (argv[0] === 'find-generic-password') console.log('eA');
}
`, { mode: 0o700 });
  const probe = new ScriptedProbe();
  const store = createKeychainStore({ securityPath: wrapper, probe: probe.probe, timeoutMs: 1000 });
  await store.set('some-ref', new Secret('x'));
  assert.equal((await store.get('some-ref')).reveal(), 'x');
  await store.delete('some-ref');
  const { readFileSync } = await import('node:fs');
  const items = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; input: string });
  assert.deepEqual(items.map(({ argv }) => argv[0]), ['-i', 'find-generic-password', 'find-generic-password', 'delete-generic-password']);
  for (const { argv, input } of items) {
    if (argv[0] === '-i') assert.ok(input.trimEnd().endsWith(JSON.stringify(path)));
    else assert.equal(argv.at(-1), path);
  }
  assert.ok(probe.calls.length >= items.length && probe.calls.every((value) => value === path));
});

test('KEY-03 a one-byte part and an exact 1024-byte UTF-8 part round-trip', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const keychain = lockableKeychain(t);
  const store = createKeychainStore({ keychainPath: keychain.path, securityPath: keychain.securityPath });
  const max = 'é'.repeat(512);
  await store.setParts([{ ref: 'bundle-0', secret: new Secret('x') }, { ref: 'bundle-1', secret: new Secret(max) }]);
  assert.equal((await store.get('bundle-0')).reveal(), 'x');
  assert.ok((await store.get('bundle-1')).reveal() === max);
});
