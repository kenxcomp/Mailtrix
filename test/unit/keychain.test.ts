import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychainStore, keychainState } from '../../src/credentials/keychain.ts';
import { createKeychainProbe } from '../../src/credentials/probe.ts';
import { Secret } from '../../src/domain/secret.ts';
import { lockableKeychain, ScriptedProbe, type ProbeAnswer } from '../support/lockable-keychain.ts';
import { NOT_MACOS, recordingWrapper, tempDir, tempKeychain } from '../support/system.ts';

const REF = '11111111-2222-3333-4444-555555555555';
const UNAVAILABLE = { code: 'credential_unavailable' };
const signal = AbortSignal.timeout(20_000);

test('the built-in probe tells unlocked, locked and missing keychains apart', { skip: NOT_MACOS }, async (t) => {
  const keychain = lockableKeychain(t);
  const probe = createKeychainProbe();
  assert.equal(await probe(keychain.path, signal), true);
  keychain.lock();
  assert.equal(await probe(keychain.path, signal), false);
  await assert.rejects(probe(join(tempDir(t), 'none.keychain-db'), signal), UNAVAILABLE);
  keychain.unlock();
  assert.equal(await probe(keychain.path, signal), true);
  assert.equal(keychain.calls().length, 0);
});

test('no item command starts unless the preflight says unlocked', { skip: NOT_MACOS }, async (t) => {
  for (const answer of ['locked', 'missing', 'error', 'hang'] satisfies ProbeAnswer[]) {
    const keychain = lockableKeychain(t);
    const scripted = new ScriptedProbe();
    scripted.answer = answer;
    const store = createKeychainStore({ keychainPath: keychain.path, securityPath: keychain.securityPath, probe: scripted.probe, timeoutMs: 100 });
    const secret = new Secret('x');
    for (const action of [store.get(REF), store.set(REF, secret), store.setParts([{ ref: `${REF}-0`, secret }]), store.delete(REF)]) await assert.rejects(action, UNAVAILABLE, answer);
    assert.deepEqual(keychain.calls(), [], answer);
    assert.equal(scripted.calls.length, 4);
  }
});

test('a keychain that locks between write and read stops before the read', { skip: NOT_MACOS }, async (t) => {
  const keychain = lockableKeychain(t);
  const scripted = new ScriptedProbe();
  scripted.script.push('unlocked', 'locked');
  const store = createKeychainStore({ keychainPath: keychain.path, securityPath: keychain.securityPath, probe: scripted.probe });
  await assert.rejects(store.set(REF, new Secret('x')), UNAVAILABLE);
  assert.deepEqual(keychain.itemCommands(), [['-i']]);
});

test('all parts go through one run with one preflight', { skip: NOT_MACOS }, async (t) => {
  const wrapper = recordingWrapper(t, '/usr/bin/security');
  const scripted = new ScriptedProbe();
  const store = createKeychainStore({ keychainPath: tempKeychain(t), securityPath: wrapper.path, probe: scripted.probe });
  const values = ['a'.repeat(1024), 'ż\n"b"'];
  await store.setParts(values.map((value, index) => ({ ref: `${REF}-${index}`, secret: new Secret(value) })));
  assert.equal(scripted.calls.length, 1);
  assert.deepEqual(wrapper.calls().map((call) => call.argv), [['-i']]);
  assert.deepEqual(await Promise.all(values.map(async (_, index) => (await store.get(`${REF}-${index}`)).reveal())), values);
  await assert.rejects(store.setParts([{ ref: `${REF}-9`, secret: new Secret('x'.repeat(1025)) }]), { code: 'credential_too_large' });
});

test('without a configured path every item command names the default keychain', { skip: NOT_MACOS }, async (t) => {
  const path = join(tempDir(t), 'my default.keychain-db');
  const scripted = new ScriptedProbe();
  // Answers only the question for the default keychain, so no real keychain can be reached.
  const wrapper = recordingWrapper(t, '', `echo '    "${path}"'`);
  const store = createKeychainStore({ securityPath: wrapper.path, probe: scripted.probe });
  await assert.rejects(store.get(REF), UNAVAILABLE);
  assert.equal(scripted.calls.length, 0, 'the file does not exist');
  assert.deepEqual(wrapper.calls().map((call) => call.argv), [['default-keychain']]);

  const existing = tempKeychain(t);
  const found = recordingWrapper(t, '', `echo '    "${existing}"'`);
  assert.ok(existsSync(existing));
  await assert.rejects(createKeychainStore({ securityPath: found.path, probe: scripted.probe }).get(REF), UNAVAILABLE);
  assert.deepEqual(scripted.calls, [existing]);
  assert.equal(found.calls().at(-1)!.argv.at(-1), existing);
});

test('the state for doctor reads no item', { skip: NOT_MACOS }, async (t) => {
  const keychain = lockableKeychain(t);
  const options = { keychainPath: keychain.path, securityPath: keychain.securityPath };
  assert.equal(await keychainState(options), 'unlocked');
  keychain.lock();
  assert.equal(await keychainState(options), 'locked');
  await assert.rejects(keychainState({ ...options, keychainPath: `${keychain.path}.gone` }), UNAVAILABLE);
  assert.deepEqual(keychain.itemCommands(), []);
});
