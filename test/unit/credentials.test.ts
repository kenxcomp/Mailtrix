import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { HOME_FILES } from '../../src/domain/contracts/settings.ts';
import { tryLock } from '../../src/app/lock.ts';
import { createServices, type NewAccount, type ServiceCheckpoint } from '../../src/app/services.ts';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeClock, MemoryCredentialStore } from '../support/fakes.ts';
import { NOT_MACOS, recordingWrapper, tempDir, tempKeychain } from '../support/system.ts';

const REF = '11111111-2222-3333-4444-555555555555';
const input: NewAccount = { id: 'a', address: 'a@example.test', host: 'imap.example.test', port: 993, tlsMode: 'tls', username: 'a' };

test('keychain items round-trip and leave no trace in arguments', { skip: NOT_MACOS }, async (t) => {
  const wrapper = recordingWrapper(t, '/usr/bin/security');
  const store = createKeychainStore({ keychainPath: tempKeychain(t), securityPath: wrapper.path });
  const value = 'zażółć 密码 "quoted" \'x\' \\ \n second line';
  await store.set(REF, new Secret(value));
  assert.equal((await store.get(REF)).reveal(), value);
  await store.delete(REF);
  await store.delete(REF);
  await assert.rejects(store.get(REF), { code: 'credential_missing' });
  const argv = JSON.stringify(wrapper.calls().map((c) => c.argv));
  assert.ok(!argv.includes(Buffer.from(value).toString('base64url')) && !argv.includes('-X'));
});

test('the keychain tool failing, lying or hanging is reported as unavailable', async (t) => {
  const run = (script: string, timeoutMs = 5000) => createKeychainStore({ securityPath: recordingWrapper(t, '', script).path, timeoutMs });
  await assert.rejects(run('exit 36').get(REF), { code: 'credential_unavailable' });
  await assert.rejects(run('exit 44').set(REF, new Secret('x')), { code: 'credential_unavailable' });
  await assert.rejects(run('echo b3RoZXI').set(REF, new Secret('x')), { code: 'credential_unavailable' });
  await assert.rejects(run('sleep 5', 300).get(REF), { code: 'credential_unavailable' });
  await assert.rejects(createKeychainStore({ keychainPath: '/nonexistent/x.keychain-db' }).get(REF), { code: 'credential_unavailable' });
  await assert.rejects(createKeychainStore({ securityPath: '/nonexistent/security' }).get(REF), { code: 'credential_unavailable' });
});

const STEPS: ServiceCheckpoint[] = ['credential.ref_created', 'credential.item_written', 'credential.committed', 'credential.before_cleanup'];

test('a crash at any step leaves a consistent account and the next command cleans up', async (t) => {
  for (const step of STEPS) {
    const home = join(tempDir(t), 'home');
    const credentials = new MemoryCredentialStore();
    const clock = new FakeClock();
    const crash = createServices({ home, clock, credentials, checkpoint: (name) => { if (name === step) throw new Error('crash'); } });
    const normal = createServices({ home, clock, credentials });
    t.after(() => { crash.close(); normal.close(); });
    const committed = step === 'credential.committed' || step === 'credential.before_cleanup';

    await assert.rejects(crash.accounts.add(input, new Secret('one')), /crash/);
    assert.equal(normal.accounts.list().length, committed ? 1 : 0, step);
    if (!committed) await normal.accounts.add(input, new Secret('one'));
    const secretInUse = () => credentials.items.get(normal.accounts.list()[0]!.credentialRef);

    await assert.rejects(crash.accounts.setPassword('a', new Secret('two')), /crash/);
    assert.equal(secretInUse(), committed ? 'two' : 'one', step);

    await normal.accounts.setPassword('a', new Secret('three'));
    assert.equal(secretInUse(), 'three');
    assert.equal(credentials.items.size, 1, step);

    if (committed) {
      await assert.rejects(crash.accounts.remove('a'), /crash/);
      assert.equal(normal.accounts.list().length, 0);
      assert.equal(credentials.items.size, 1);
      await normal.accounts.add(input, new Secret('four'));
      assert.deepEqual([...credentials.items.values()], ['four']);
    }
  }
});

test('a password change loses against an account that was replaced or resumed meanwhile', async (t) => {
  const home = join(tempDir(t), 'home');
  const credentials = new MemoryCredentialStore();
  const clock = new FakeClock();
  const other = createServices({ home, clock, credentials });
  const slow = createServices({ home, clock, credentials, checkpoint: (name) => { if (name === 'credential.item_written') other.accounts.resume('a'); } });
  t.after(() => { other.close(); slow.close(); });
  await other.accounts.add(input, new Secret('old'));
  await assert.rejects(slow.accounts.setPassword('a', new Secret('new')), { code: 'conflict' });
  assert.deepEqual([...credentials.items.values()], ['old']);

  // Waiting for the lock while the account is removed and added again.
  const lock = tryLock(home, HOME_FILES.credentialLock)!;
  const late = other.accounts.setPassword('a', new Secret('late'));
  late.catch(() => {});
  const db = openDatabase(home, 'readwrite');
  db.exec("UPDATE accounts SET generation = 'replaced'");
  db.close();
  lock.release();
  await assert.rejects(late, { code: 'conflict' });
  assert.deepEqual([...credentials.items.values()], ['old']);
});

test('a failed deletion is retried by the next command', async (t) => {
  const home = join(tempDir(t), 'home');
  const credentials = new MemoryCredentialStore();
  const services = createServices({ home, clock: new FakeClock(), credentials, checkpoint: (name) => { if (name === 'credential.before_cleanup') credentials.unavailable = fail; } });
  t.after(() => services.close());
  let fail = false;
  await services.accounts.add(input, new Secret('one'));
  fail = true;
  await services.accounts.remove('a');
  assert.equal(credentials.items.size, 1);
  credentials.unavailable = fail = false;
  await services.llm.add({ id: 'p', provider: 'ollama', baseUrl: 'http://127.0.0.1:1', model: 'm' }, new Secret('key'));
  assert.deepEqual([...credentials.items.values()], ['key']);
});

test('invalid input is refused without repeating it', async (t) => {
  const services = createServices({ home: join(tempDir(t), 'home'), clock: new FakeClock(), credentials: new MemoryCredentialStore() });
  t.after(() => services.close());
  const bad: Partial<NewAccount>[] = [
    { id: 'UPPER' }, { id: '' }, { address: 'nobody' }, { host: 'a b' }, { port: 0 }, { pollSeconds: 59 }, { pollSeconds: 301 }, { trustedCertPem: 'SENTINEL' }, { username: 'a\r\nb' }, { mailboxes: [''] },
  ];
  for (const change of bad) {
    await assert.rejects(services.accounts.add({ ...input, ...change }, new Secret('x')), (e: Error & { code: string }) => e.code === 'invalid_input' && !e.message.includes('SENTINEL'), JSON.stringify(change));
  }
  await assert.rejects(services.accounts.add(input, new Secret('x'.repeat(1025))), { code: 'credential_too_large' });
  for (const baseUrl of ['http://example.test', 'ftp://127.0.0.1', 'https://user:pw@example.test', 'nope', 'https://example.test/?key=1']) {
    await assert.rejects(services.llm.add({ id: 'p', provider: 'anthropic', baseUrl, model: 'm' }, null), { code: 'invalid_input' }, baseUrl);
  }
  assert.throws(() => services.rules.add({ name: 'r', match: {}, action: { mute: true } }), { code: 'invalid_input' });
  assert.throws(() => services.rules.setEnabled('1', true), { code: 'not_found' });
  assert.throws(() => services.preferences.add('é'.repeat(501)), { code: 'invalid_input' });
  services.preferences.add('😀'.repeat(500));
});
