import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createServices, type ServiceCheckpoint } from '../../src/app/services.ts';
import { assertSafeHome, ensureHome } from '../../src/app/paths.ts';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { AUDIT_EVENTS, CHAT_AUDIT_EVENTS, HUB_AUDIT_EVENTS, WRITE_AUDIT_EVENTS } from '../../src/domain/contracts/enums.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/storage/migrations/index.ts';
import { lockableKeychain } from '../support/lockable-keychain.ts';
import { childEnv, cliEnv, NOT_MACOS, recordingWrapper, runCli, tempDir, tempKeychain } from '../support/system.ts';
import { bounded, cycle, force, login, mockModel, rig } from './harness.ts';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { vendorRig } from './vendor-harness.ts';
import { mcp } from './mcp-client.ts';

const mac = { ...bounded, skip: NOT_MACOS };

test('STORE-01 two processes migrate a fresh home and reopening preserves its schema', mac, async (t) => {
  const env = cliEnv(t);
  const databaseModule = new URL('../../src/storage/database.ts', import.meta.url).href;
  const program = 'const {openDatabase}=await import(process.argv[1]);openDatabase(process.env.MAILTRIX_HOME,"readwrite").close()';
  const run = async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, databaseModule], { env: childEnv(env), stdio: ['ignore', 'ignore', 'pipe'], timeout: 8000 });
    t.after(() => { child.kill('SIGKILL'); });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [status] = await once(child, 'close');
    return { status, stderr };
  };
  ensureHome(childEnv(env));
  const results = await Promise.all([run(), run()]);
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  const read = () => {
    const db = openDatabase(env.MAILTRIX_HOME, 'readwrite');
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
      assert.equal(db.prepare('SELECT version FROM rulebook_meta').get()?.version, 1);
      return db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    } finally { db.close(); }
  };
  const schema = read();
  for (const match of MIGRATIONS[0]!.sql.matchAll(/CREATE (?:VIRTUAL )?(?:TABLE|INDEX|TRIGGER) (\w+)/g)) {
    assert.ok(schema.some((row) => row.name === match[1]), match[1]);
  }
  assert.deepEqual(read(), schema);
});

test('STORE-02 failed and too-new migrations leave schema and data intact', bounded, (t) => {
  const home = tempDir(t);
  openDatabase(home, 'readwrite').close();
  assert.throws(() => openDatabase(home, 'readwrite', [
    ...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'CREATE TABLE sentinel (id INTEGER); SELECT * FROM nonexistent;' },
  ]));
  const db = openDatabase(home, 'readwrite');
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='sentinel'").get(), undefined);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
  db.exec('PRAGMA user_version=' + (SCHEMA_VERSION + 1));
  db.close();
  for (const mode of ['readonly', 'readwrite'] as const) assert.throws(() => openDatabase(home, mode), { code: 'schema_too_new' });
  const newer = openDatabase(home, 'readwrite', [...MIGRATIONS, { version: SCHEMA_VERSION + 1, sql: 'CREATE TABLE sentinel (id INTEGER)' }]);
  t.after(() => newer.close());
  assert.equal(newer.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION + 1);
  assert.equal(newer.prepare("SELECT name FROM sqlite_schema WHERE name='sentinel'").get(), undefined);
});

test('STORE-03 audit history is append-only and account removal removes searchable mail', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  const engine = await r.engine();
  await cycle(engine);
  r.services.accounts.setPolicy('primary', 'cloud_full');
  r.services.accounts.resume('primary');
  const pref = r.services.preferences.add('My preference');
  r.services.preferences.remove(pref);
  await r.services.accounts.setPassword('primary', r.password);
  r.append('searchable token');
  await cycle(engine);
  assert.equal(model.requests.length, 1);
  const search = "SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'searchable'";
  assert.equal(r.rows(search).length, 1);
  const db = openDatabase(r.home, 'readwrite');
  try {
    assert.throws(() => db.exec("UPDATE audit_log SET event='changed'"));
    assert.throws(() => db.exec('DELETE FROM audit_log'));
  } finally { db.close(); }
  const vendors = vendorRig(t);
  const { oauth, api } = await vendors.gmail();
  await FakeChannels.start(vendors.net);
  const phase2 = createServices({ ...r, http: vendors.http });
  t.after(() => phase2.close());
  await vendors.login(oauth, (login) => phase2.accounts.addOAuth(vendors.input(oauth, api.address), login));
  await vendors.login(oauth, (login) => phase2.accounts.reauth('gmail', login));
  await r.clock.advance(56 * 60_000);
  await phase2.accounts.test('gmail');
  await phase2.channels.add({ id: 'audit-hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  phase2.channels.update('audit-hook', { minSeverity: 'urgent' });
  await phase2.channels.test('audit-hook');
  await phase2.channels.remove('audit-hook');
  phase2.sections.add({ id: 'audit', title: 'Audit' });
  phase2.sections.rename('audit', 'Archive');
  phase2.sections.remove('audit');
  const channelAudit = r.rows("SELECT account_id, detail_json FROM audit_log WHERE event='channel.request'");
  assert.deepEqual(channelAudit.map(({ account_id, detail_json }) => ({
    account_id, detail: JSON.parse(String(detail_json)),
  })), [{ account_id: null, detail: { channel: 'audit-hook', kind: 'webhook', content: 'minimal', notification: null } }]);
  const earlier = r.rows('SELECT * FROM audit_log ORDER BY id');
  await r.services.accounts.remove('primary');
  await r.services.llm.remove('model');
  assert.deepEqual(r.rows(search), []);
  assert.deepEqual(r.rows('SELECT id FROM messages'), []);
  const audit = r.rows('SELECT * FROM audit_log ORDER BY id');
  assert.deepEqual(audit.slice(0, earlier.length), earlier);
  // Those of Phase 1 and 2. Later ones are covered by AUD-01 and the tests of Phases 4A and 4B.
  const later: readonly string[] = [...WRITE_AUDIT_EVENTS, ...HUB_AUDIT_EVENTS, ...CHAT_AUDIT_EVENTS];
  const reading = AUDIT_EVENTS.filter((event) => !later.includes(event));
  for (const event of reading) assert.ok(audit.some((row) => row.event === event), event);
});

test('STORE-04 creates a private home and private files and refuses the iCloud path', bounded, (t) => {
  const root = tempDir(t);
  const home = ensureHome({ MAILTRIX_HOME: join(root, 'data') });
  assert.equal(statSync(home).mode & 0o777, 0o700);
  const db = openDatabase(home, 'readwrite');
  try {
    const files = readdirSync(home, { withFileTypes: true }).filter((entry) => entry.isFile());
    assert.ok(files.length > 0);
    for (const file of files) assert.equal(statSync(join(home, file.name)).mode & 0o777, 0o600);
  } finally { db.close(); }
  assert.throws(() => assertSafeHome(join(root, 'Library/Mobile Documents/com~apple~CloudDocs/mail'), root), { code: 'unsafe_home' });
});

test('STORE-05 CLI writes during a pending daemon batch and both changes persist', mac, async (t) => {
  const r = await rig(t);
  const env = { ...cliEnv(t), MAILTRIX_HOME: r.home };
  r.append('daemon change');
  const engine = await r.engine({ async checkpoint(name) {
    if (name !== 'sync.before_commit') return;
    const result = await runCli(env, ['pref', 'add', 'concurrent preference', '--json'], { timeoutMs: 5000 });
    assert.equal(result.code, 0, result.stderr);
  } });
  await cycle(engine);
  assert.deepEqual(r.rows('SELECT subject FROM messages'), [{ subject: 'daemon change' }]);
  assert.deepEqual(r.rows('SELECT text FROM preferences'), [{ text: 'concurrent preference' }]);
});

test('CRED-01 actual Keychain round trip, UTF-8 byte limit, and missing file fails closed', mac, async (t) => {
  const path = tempKeychain(t);
  const wrapper = recordingWrapper(t, '/usr/bin/security');
  const store = createKeychainStore({ keychainPath: path, securityPath: wrapper.path });
  const secret = 'é'.repeat((LIMITS.secretMaxBytes - 2) / 2) + '"\n';
  await store.set('limit-fixture', new Secret(secret));
  assert.equal((await store.get('limit-fixture')).reveal(), secret);
  await assert.rejects(async () => store.set('too-large', new Secret(secret + 'X')), { code: 'credential_too_large' });
  await store.delete('limit-fixture');
  await assert.rejects(store.get('limit-fixture'), { code: 'credential_missing' });
  unlinkSync(path);
  // A broken preflight must never cause the real security command to target the login keychain.
  const guard = recordingWrapper(t, '/usr/bin/security', 'exit 1');
  const absent = createKeychainStore({ keychainPath: path, securityPath: guard.path });
  for (const operation of [() => absent.get('limit-fixture'), () => absent.set('limit-fixture', new Secret('x')), () => absent.delete('limit-fixture')]) {
    await assert.rejects(operation, { code: 'credential_unavailable' });
  }
  assert.equal(guard.calls().length, 0);
});

test('CRED-02 credential never appears in child arguments or files under the data home', mac, async (t) => {
  const home = tempDir(t);
  const path = tempKeychain(t);
  const wrapper = recordingWrapper(t, '/usr/bin/security');
  const r = await rig(t);
  const service = createServices({ home, clock: r.clock, credentials: createKeychainStore({ keychainPath: path, securityPath: wrapper.path }) });
  t.after(() => service.close());
  const canary = 'Mailbox-secret-9b2:é';
  await service.accounts.add(r.account, new Secret(canary));
  const encoded = [canary, Buffer.from(canary).toString('base64url'), Buffer.from(canary).toString('hex'), Buffer.from(canary).toString('base64url').split('').map((c) => c.charCodeAt(0).toString(16)).join('')];
  assert.ok(wrapper.calls().length);
  for (const call of wrapper.calls()) for (const token of encoded) assert.ok(!JSON.stringify(call.argv).includes(token));
  const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(files.length);
  for (const file of files) for (const token of encoded) assert.ok(!readFileSync(join(file.parentPath, file.name)).includes(token));
});

test('CRED-03 downstream model errors echoing credentials never expose them in query output or logs', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  const canary = 'Private-Canary-068a';
  await r.services.accounts.setPassword('primary', new Secret(canary));
  r.server.password = canary;
  model.reply = () => ({ status: 400, body: canary });
  const logs: unknown[] = [];
  const engine = await r.engine({ logger: { log: (...args) => { logs.push(args); } } });
  await cycle(engine);
  r.append('visible message');
  await cycle(engine);
  assert.equal(model.requests.length, 1);
  const sandbox = tempDir(t);
  const connection = await mcp(t, {
    MAILTRIX_HOME: r.home, MAILTRIX_KEYCHAIN: join(sandbox, 'unused-keychain'),
    MAILTRIX_NOTIFIER: 'none', MAILTRIX_LAUNCH_AGENTS_DIR: join(sandbox, 'LaunchAgents'),
  });
  const result = await connection.call('list_unread', {});
  assert.equal(result.messages.length, 1);
  const classification = await connection.call('classify_and_summarize', { message_id: result.messages[0]!.id });
  r.server.fault = (c) => login.test(c.name) ? { kind: 'reply', tagged: 'NO [AUTHENTICATIONFAILED] ' + canary } : undefined;
  await assert.rejects(r.services.accounts.test('primary'), (error: Error) => {
    assert.ok(!error.message.includes(canary));
    assert.equal((error as Error & { code?: string }).code, 'auth_failed');
    return true;
  });
  for (const value of [logs, model.requests.map((x) => x.body), result, classification]) {
    assert.ok(!JSON.stringify(value).includes(canary));
  }
});

test('CRED-04 unavailable credentials retry and missing credentials are classified separately', bounded, async (t) => {
  const r = await rig(t);
  const engine = await r.engine();
  const ref = r.services.accounts.list()[0]!.credentialRef;
  r.credentials.unavailable = true;
  const failed = await engine.runOnce(force);
  assert.equal(failed.accounts[0]?.errorCode, 'credential_unavailable');
  assert.equal(r.server.connections, 0);
  r.credentials.unavailable = false;
  await cycle(engine);
  assert.ok(r.server.connections > 0);
  await r.credentials.delete(ref);
  const missing = await engine.runOnce(force);
  assert.equal(missing.accounts[0]?.errorCode, 'credential_missing');
});

test('CRED-04 a timed-out security command maps to credential_unavailable', mac, async (t) => {
  const wrapper = recordingWrapper(t, '/usr/bin/security', 'exec sleep 0.3');
  const store = createKeychainStore({ keychainPath: tempKeychain(t), securityPath: wrapper.path, timeoutMs: 60 });
  await assert.rejects(store.get('timeout-fixture'), { code: 'credential_unavailable' });
});

for (const action of ['add', 'change', 'remove'] as const) {
  test('CRED-05 recovers from interrupted ' + action + ' and isolates equal account ids across homes', bounded, async (t) => {
    const r = await rig(t);
    const home = tempDir(t);
    const crash = new Error('credential interruption');
    let armed = false;
    const checkpoint: ServiceCheckpoint = action === 'remove' ? 'credential.committed' : 'credential.item_written';
    const service = createServices({ home, clock: r.clock, credentials: r.credentials, checkpoint(name) {
      if (armed && name === checkpoint) throw crash;
    } });
    const other = new Secret('distinct secret');
    try {
      if (action !== 'add') await service.accounts.add(r.account, other);
      armed = true;
      const operation = action === 'add' ? service.accounts.add(r.account, other)
        : action === 'change' ? service.accounts.setPassword('primary', new Secret('uncommitted'))
        : service.accounts.remove('primary');
      await assert.rejects(operation, (error) => error === crash);
    } finally { service.close(); }
    const { createEngine } = await import('../../src/app/engine.ts');
    const recovery = await createEngine({ home, clock: r.clock, credentials: r.credentials, notifier: r.notifier });
    await recovery.stop();
    const restarted = createServices({ home, clock: r.clock, credentials: r.credentials });
    try {
      assert.equal(restarted.accounts.list().length, action === 'change' ? 1 : 0);
      const original = r.services.accounts.list()[0]!;
      assert.equal((await r.credentials.get(original.credentialRef)).reveal(), r.password.reveal());
      if (action === 'change') {
        const separate = restarted.accounts.list()[0]!;
        assert.notEqual(separate.credentialRef, original.credentialRef);
        assert.equal((await r.credentials.get(separate.credentialRef)).reveal(), other.reveal());
      }
      assert.equal(r.credentials.items.size, action === 'change' ? 2 : 1);
    } finally { restarted.close(); }
  });
}

test('CRED-04 a locked Keychain fails fast with credential_unavailable and starts no item command', mac, async (t) => {
  const keychain = lockableKeychain(t);
  const store = createKeychainStore({ keychainPath: keychain.path, securityPath: keychain.securityPath, timeoutMs: 3000 });
  await store.set('locked-fixture', new Secret('fixture password'));
  assert.equal((await store.get('locked-fixture')).reveal(), 'fixture password');
  keychain.lock();
  const before = keychain.itemCommands().length;
  await assert.rejects(store.get('locked-fixture'), { code: 'credential_unavailable' });
  await assert.rejects(store.set('locked-fixture', new Secret('other')), { code: 'credential_unavailable' });
  await assert.rejects(store.delete('locked-fixture'), { code: 'credential_unavailable' });
  // On a locked keychain any item command makes macOS ask for the password, so none may even start.
  assert.deepEqual(keychain.itemCommands().slice(before), []);
  keychain.unlock();
  assert.equal((await store.get('locked-fixture')).reveal(), 'fixture password');
});

test('CRED-05 a paused password change cannot replace the credential of a re-added account', bounded, async (t) => {
  const r = await rig(t);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const slow = createServices({ home: r.home, clock: r.clock, credentials: r.credentials, checkpoint(name) {
    if (name === 'credential.item_written') {
      reached.resolve();
      return release.promise;
    }
  } });
  t.after(() => slow.close());
  const replacement = new Secret('replacement password');
  const change = slow.accounts.setPassword('primary', new Secret('slow change password'));
  const checked = change.catch((error: unknown) => {
    assert.equal((error as { code?: string }).code, 'conflict');
  });
  let readd: Promise<void> | undefined;
  try {
    await Promise.race([
      reached.promise,
      checked.then(() => assert.fail('password change did not reach its checkpoint')),
    ]);
    readd = (async () => {
      try {
        await r.services.accounts.remove('primary');
      } catch (error) {
        assert.equal((error as { code?: string }).code, 'conflict');
        await checked;
        await r.services.accounts.remove('primary');
      }
      await r.services.accounts.add(r.account, replacement);
    })();
  } finally {
    release.resolve();
    await Promise.all([checked, readd]);
  }
  const account = r.services.accounts.list()[0]!;
  assert.equal((await r.credentials.get(account.credentialRef)).reveal(), 'replacement password');
  assert.equal(r.credentials.items.size, 1);
});
