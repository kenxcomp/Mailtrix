import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { silentLogger } from '../../src/app/logger.ts';
import { createServices } from '../../src/app/services.ts';
import { createTokenSource, RecordedLoginFailure, type TokenCheckpoint } from '../../src/app/token-source.ts';
import { readBundle } from '../../src/credentials/bundle.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { tokenBundleSchema } from '../../src/domain/contracts/oauth.ts';
import type { AccessTokens } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import { getAccount, getStatus } from '../../src/storage/accounts.ts';
import { partsOf } from '../../src/storage/credential-refs.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { FakeClock, MemoryCredentialStore } from '../support/fakes.ts';
import { eventually, tempDir } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';

const HOUR = 60 * 60_000;

async function setup(t: test.TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  await FakeGmail.start(net, oauth, clock);
  const credentials = new MemoryCredentialStore();
  const home = join(tempDir(t), 'home');
  const services = createServices({ home, clock, credentials, http: net.transport });
  const login = { method: 'loopback' as const, clientSecret: async () => new Secret(oauth.clientSecret!), prompt: (p: { kind: string; url?: string }) => { void oauth.browse(p.url!); } };
  await services.accounts.addOAuth({ id: 'a', provider: 'gmail', address: 'user@gmail.test', clientId: 'client-fixture' }, login);
  const db = openDatabase(home, 'readwrite');
  t.after(() => { services.close(); db.close(); });
  const owner = () => ({ id: 'a', generation: getAccount(db, 'a')!.generation });
  /** Each call stands for another process. */
  const source = (checkpoint?: (name: TokenCheckpoint) => void | Promise<void>, redactor = createRedactor()) =>
    createTokenSource({ home, db, clock, credentials, http: net.transport, redactor, logger: silentLogger, actor: 'daemon', ...(checkpoint ? { checkpoint } : {}) });
  const stored = () => { const { credentialRef: ref } = getAccount(db, 'a')!; return readBundle(credentials, ref, partsOf(db, ref), tokenBundleSchema); };
  const refs = () => db.prepare('SELECT state, count(*) AS n FROM credential_refs GROUP BY state').all().map((r) => `${r['state']}:${r['n']}`);
  const notices = () => db.prepare("SELECT state FROM notifications WHERE kind = 'system'").all().map((r) => r['state']);
  const refreshes = () => oauth.tokenRequests('refresh_token').length;
  return { clock, net, oauth, credentials, services, login, db, owner, source, stored, refs, notices, refreshes };
}
const signal = new AbortController().signal;
const get = async (tokens: AccessTokens) => (await tokens.get(signal)).reveal();

test('parallel callers share one refresh, and a refresh keeps or replaces the refresh token', async (t) => {
  const s = await setup(t);
  const source = s.source();
  const first = await get(source.forAccount(s.owner()));
  assert.equal(s.refreshes(), 0);
  await s.clock.jump(HOUR - 5 * 60_000 + 1);
  const { refresh_token: kept } = await s.stored();
  const sessions = Array.from({ length: 5 }, () => source.forAccount(s.owner()));
  const tokens = await Promise.all([...sessions, ...sessions].map(get));
  assert.equal(new Set(tokens).size, 1);
  assert.notEqual(tokens[0], first);
  assert.equal(s.refreshes(), 1);
  assert.equal((await s.stored()).refresh_token, kept);
  assert.deepEqual(s.refs(), ['active:1']);

  // All report the same rejected token, and one refresh answers them all.
  s.oauth.rotates = true;
  const rejected = new Secret(tokens[0]!);
  const replaced = await Promise.all(sessions.map((session) => session.replace(rejected, signal)));
  assert.equal(new Set(replaced.map((secret) => secret.reveal())).size, 1);
  assert.equal(s.refreshes(), 2);
  assert.notEqual((await s.stored()).refresh_token, kept);
  assert.equal(await get(sessions[0]!), (await s.stored()).access_token);
});

test('a caller that gives up does not wait for the refresh of the others, and one that already did starts none', async (t) => {
  const s = await setup(t);
  await s.clock.jump(HOUR);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const source = s.source(async (name) => { if (name === 'oauth.refresh_answered') await held; });
  await assert.rejects(source.forAccount(s.owner()).get(AbortSignal.abort()), { code: 'timeout' });
  assert.equal(s.refreshes(), 0);
  const gone = new AbortController();
  const first = source.forAccount(s.owner()).get(gone.signal);
  const second = get(source.forAccount(s.owner()));
  await eventually(() => s.refreshes() === 1);
  gone.abort();
  await assert.rejects(first, { code: 'timeout' });
  release();
  assert.equal(await second, (await s.stored()).access_token);
  assert.equal(s.refreshes(), 1);
});

test('a permanent refusal is stored once with a notice, a temporary one is not', async (t) => {
  const s = await setup(t);
  await s.clock.jump(HOUR);
  for (const [status, code] of [[500, 'network_error'], [429, 'rate_limited'], [408, 'timeout'], [400, 'protocol_error']] as const) {
    s.oauth.host.intercept = () => ({ status, body: 'nonsense' });
    await assert.rejects(get(s.source().forAccount(s.owner())), { code });
  }
  s.oauth.host.intercept = () => ({ status: 400, json: { error: 'temporarily_unavailable' } });
  await assert.rejects(get(s.source().forAccount(s.owner())), { code: 'network_error' });
  assert.equal(getStatus(s.db, 'a').state, 'ok');
  s.oauth.host.intercept = () => undefined;
  s.oauth.answer = { scope: 'https://mail.google.com/' };
  await assert.rejects(get(s.source().forAccount(s.owner())), RecordedLoginFailure);
  s.oauth.answer = {};
  s.oauth.revoke('user@gmail.test');
  await assert.rejects(get(s.source().forAccount(s.owner())), { code: 'auth_failed' });
  assert.equal(getStatus(s.db, 'a').state, 'auth_failed');
  assert.deepEqual(s.notices(), ['pending']);
});

test('of two processes, one failing and one succeeding, the account works in either order', async (t) => {
  for (const failureFirst of [true, false]) {
    const s = await setup(t);
    await s.clock.jump(HOUR);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let answered = () => {};
    const waiting = new Promise<void>((resolve) => { answered = resolve; });
    // The slow process has its answer and pauses before it stores anything.
    let slowRefused = !failureFirst;
    s.oauth.host.intercept = () => (slowRefused ? { status: 400, json: { error: 'invalid_grant' } } : undefined);
    const slow = get(s.source(async (name) => { if (name === 'oauth.refresh_answered') { answered(); await held; } }).forAccount(s.owner()));
    slow.catch(() => {});
    await waiting;
    slowRefused = failureFirst;
    const quick = get(s.source().forAccount(s.owner()));
    if (failureFirst) await assert.rejects(quick, { code: 'auth_failed' }); else await quick;
    slowRefused = false;
    release();
    assert.equal(await slow, (await s.stored()).access_token);
    assert.equal(getStatus(s.db, 'a').state, 'ok');
    assert.deepEqual(s.notices().filter((state) => state === 'pending'), []);
    assert.deepEqual(s.refs(), ['active:1']);
  }
});

test('a refresh that ends after reauth or removal changes nothing', async (t) => {
  for (const refused of [false, true]) {
    for (const change of ['reauth', 'remove'] as const) {
      const s = await setup(t);
      await s.clock.jump(HOUR);
      const owner = s.owner();
      let after: unknown;
      const read = () => s.db.prepare('SELECT * FROM accounts').all().map((r) => ({ ...r }));
      const source = s.source(async (name) => {
        if (name !== 'oauth.refresh_answered') return;
        s.oauth.host.intercept = () => undefined;
        await (change === 'reauth' ? s.services.accounts.reauth('a', s.login) : s.services.accounts.remove('a'));
        after = read();
      });
      s.oauth.host.intercept = () => (refused ? { status: 400, json: { error: 'invalid_grant' } } : undefined);
      await assert.rejects(get(source.forAccount(owner)), { code: 'conflict' });
      assert.deepEqual(read(), after);
      assert.deepEqual(s.notices(), []);
      assert.deepEqual(s.refs(), change === 'reauth' ? ['active:1'] : []);
      assert.equal(s.credentials.items.size, change === 'reauth' ? partsOf(s.db, getAccount(s.db, 'a')!.credentialRef) : 0);
    }
  }
});

test('a bundle that is retired while it is read is read again', async (t) => {
  const s = await setup(t);
  await s.clock.jump(HOUR);
  const expected = { token: '' };
  const { get: read } = s.credentials;
  let raced = false;
  s.credentials.get = async function (this: MemoryCredentialStore, ref) {
    // The other process swaps and cleans up before the first part is read.
    if (!raced && ref.endsWith('-0')) { raced = true; expected.token = await get(s.source().forAccount(s.owner())); }
    return read.call(s.credentials, ref);
  };
  assert.equal(await get(s.source().forAccount(s.owner())), expected.token);
  assert.equal(s.refreshes(), 1);
  s.credentials.get = read;
  s.credentials.items.clear();
  await assert.rejects(get(s.source().forAccount(s.owner())), { code: 'credential_missing' });
  s.credentials.unavailable = true;
  await assert.rejects(get(s.source().forAccount(s.owner())), { code: 'credential_unavailable' });
});

test('a crash or a locked keychain at any step leaves a usable login', async (t) => {
  for (const step of ['oauth.refresh_answered', 'credential.ref_created', 'credential.item_written', 'credential.committed', 'credential.before_cleanup']) {
    const s = await setup(t);
    await s.clock.jump(HOUR);
    await assert.rejects(get(s.source((name) => { if (name === step) throw new Error('crash'); }).forAccount(s.owner())), /crash/);
    assert.ok(await get(s.source().forAccount(s.owner())), step);
    await s.services.accounts.reauth('a', s.login);
    assert.deepEqual(s.refs(), ['active:1'], step);
    assert.equal(s.credentials.items.size, partsOf(s.db, getAccount(s.db, 'a')!.credentialRef));
  }
  const s = await setup(t);
  await s.clock.jump(HOUR);
  s.credentials.failAfterParts = 1;
  await assert.rejects(get(s.source().forAccount(s.owner())), { code: 'credential_unavailable' });
  s.credentials.failAfterParts = null;
  assert.ok(await get(s.source().forAccount(s.owner())));
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM audit_log WHERE event = 'credential.refreshed' AND account_id = 'a'").get()!['n'], 1);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM audit_log WHERE event = 'credential.deleted' AND account_id = 'a'").get()!['n'], 1);
});

test('every secret of a login is known to the redactor', async (t) => {
  const s = await setup(t);
  await s.clock.jump(HOUR);
  const redactor = createRedactor();
  const token = await get(s.source(undefined, redactor).forAccount(s.owner()));
  const { refresh_token: refresh, client_secret: secret } = await s.stored();
  assert.equal(redactor.redact(`${token} ${refresh} ${secret}`), '[REDACTED] [REDACTED] [REDACTED]');
});
