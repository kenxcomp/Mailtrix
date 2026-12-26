import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { LoginPrompt, OAuthLogin } from '../../src/app/login.ts';
import { createServices } from '../../src/app/services.ts';
import { tokenBundleSchema } from '../../src/domain/contracts/oauth.ts';
import { Secret } from '../../src/domain/secret.ts';
import { readBundle } from '../../src/credentials/bundle.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { receiveCode } from '../../src/oauth/loopback.ts';
import { checkScopes } from '../../src/oauth/scopes.ts';
import { validTenant } from '../../src/oauth/tenant.ts';
import { retryAfterMs } from '../../src/providers/retry-after.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { FakeOAuth, type BrowserChoice } from '../support/fake-oauth.ts';
import { FakeClock, MemoryCredentialStore } from '../support/fakes.ts';
import { tempDir } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';

const MINUTE = 60_000;

async function setup(t: test.TestContext, provider: 'gmail' | 'outlook') {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const oauth = await FakeOAuth.start(net, provider, clock);
  const address = provider === 'gmail' ? 'user@gmail.test' : 'user@outlook.test';
  if (provider === 'gmail') await FakeGmail.start(net, oauth, clock, address); else await FakeGraph.start(net, oauth, clock, address);
  const credentials = new MemoryCredentialStore();
  const services = createServices({ home: join(tempDir(t), 'home'), clock, credentials, http: net.transport });
  t.after(() => services.close());
  const prompts: LoginPrompt[] = [];
  const browser = (choice: BrowserChoice = {}, more: Partial<OAuthLogin> = {}): OAuthLogin => ({
    method: 'loopback', clientSecret: () => Promise.resolve(new Secret('google-client-secret-fixture')),
    prompt: (prompt) => { prompts.push(prompt); if (prompt.kind === 'url') void oauth.browse(prompt.url, choice); }, ...more,
  });
  const input = { id: 'a', provider, address, clientId: 'client-fixture' };
  const bundle = () => { const { credentialRef } = services.accounts.list()[0]!; return readBundle(credentials, credentialRef, credentials.items.size, tokenBundleSchema); };
  return { clock, net, oauth, credentials, services, browser, prompts, input, bundle };
}

test('scopes are compared without regard to spelling, and nothing extra passes', () => {
  const redactor = createRedactor();
  const check = (provider: 'gmail' | 'outlook', granted: string[]) => checkScopes(provider, granted, { needed: 'read_only', agreed: 'read_only' }, redactor);
  check('outlook', ['mail.read', 'HTTPS://graph.microsoft.com/user.read', 'offline_access']);
  check('gmail', ['https://www.googleapis.com/auth/gmail.readonly', 'openid']);
  for (const extra of ['Mail.ReadWrite', 'https://graph.microsoft.com/MAIL.SEND', 'Mail.Read.Shared', 'Files.Read']) {
    assert.throws(() => check('outlook', ['Mail.Read', extra]), (e: Error & { code: string }) => e.code === 'oauth_scope_missing' && e.message.includes(extra), extra);
  }
  assert.throws(() => check('gmail', ['https://www.googleapis.com/auth/gmail.readonly', 'https://mail.google.com/']), { code: 'oauth_scope_missing' });
  assert.throws(() => check('outlook', ['Mail.Read', 'a\u001b[31m']), (e: Error) => !e.message.includes('\u001b'));
  // A server that repeats a token as a scope does not get it into the message.
  redactor.register(new Secret('token-canary-1'));
  assert.throws(() => check('gmail', ['token-canary-1', 'x/token-canary-1', 'Files.Read']), (e: Error) => e.message.includes('Files.Read') && !e.message.includes('canary'));
  assert.throws(() => check('gmail', ['openid']), { code: 'oauth_scope_missing' });
});

test('only the documented tenant forms pass', () => {
  for (const tenant of ['common', 'consumers', 'organizations', '11111111-2222-3333-4444-55555555abcd', 'contoso.onmicrosoft.com']) assert.equal(validTenant(tenant), tenant);
  assert.equal(validTenant(), 'common');
  for (const tenant of ['', 'contoso', '..', 'a..b', 'a/b.c', 'a.b/', 'a.b?x', 'a b.c', `${'a'.repeat(252)}.b`]) assert.throws(() => validTenant(tenant), { code: 'invalid_input' }, tenant);
});

test('Retry-After as seconds and as a date, capped', () => {
  const now = new Date(Date.UTC(2026, 0, 1));
  assert.deepEqual(['120', '0', '', 'soon', undefined, new Date(now.getTime() + 5000).toUTCString(), new Date(0).toUTCString(), '999999999'].map((h) => retryAfterMs(h, now)), [120_000, null, null, null, null, 5000, null, 86_400_000]);
});

test('the receiver answers only the expected request', async () => {
  for (const provider of ['gmail', 'outlook'] as const) {
    const receiver = await receiveCode(provider, 'the-state');
    const { port, hostname } = new URL(receiver.redirectUri);
    assert.equal(hostname, provider === 'gmail' ? '127.0.0.1' : 'localhost');
    const ask = (path: string, options: http.RequestOptions = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, path, headers: { host: `${hostname}:${port}` }, ...options }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; }).on('end', () => resolve({ status: res.statusCode!, body }));
      }).on('error', reject).end();
    });
    const wrong: [string, http.RequestOptions?][] = [
      ['/?state=other&code=CANARY'], ['/?code=CANARY'], ['/?state=the-state'], ['/?state=the-state&code=CANARY&code=b'], ['/?state=the-state&state=the-state&code=CANARY'],
      ['/?state=the-state&code=CANARY&error=x'], ['/?state=the-state&code='], ['/callback?state=the-state&code=CANARY'], ['//?state=the-state&code=CANARY'], ['/favicon.ico'],
      ['/?state=the-state&code=CANARY', { method: 'POST' }], ['/?state=the-state&code=CANARY', { headers: { host: 'evil.test' } }], ['/?state=the-state&code=CANARY', { headers: { host: `${hostname}:1` } }],
    ];
    for (const [path, options] of wrong) {
      const { status, body } = await ask(path, options);
      assert.equal(status, 400, path);
      assert.ok(!body.includes('CANARY'));
    }
    assert.equal((await ask('/?state=the-state&code=right&session_state=x')).status, 200);
    assert.equal((await receiver.answer).reveal(), 'right');
    assert.equal((await ask('/?state=the-state&code=again')).status, 400);
    receiver.close();
    await assert.rejects(ask('/'));
  }
});

test('a login of each provider stores a complete bundle', async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    const s = await setup(t, provider);
    await s.services.accounts.addOAuth(s.input, s.browser());
    const [account] = s.services.accounts.list();
    assert.ok(account?.provider === provider && account.remoteIdentity);
    const bundle = await s.bundle();
    assert.equal(bundle.client_secret, provider === 'gmail' ? s.oauth.clientSecret : null);
    assert.equal(bundle.expires_at, s.clock.now().getTime() + 3600_000);
    const [exchange] = s.oauth.tokenRequests('authorization_code');
    assert.equal(exchange!.has('client_secret'), provider === 'gmail');
    assert.deepEqual(s.net.escaped, []);
  }
});

test('a declined, late, stopped or insufficient login stores nothing', async (t) => {
  const s = await setup(t, 'gmail');
  const add = (login: OAuthLogin) => s.services.accounts.addOAuth(s.input, login);
  await assert.rejects(add(s.browser({ error: 'access_denied' })), { code: 'oauth_failed' });
  await assert.rejects(add(s.browser({ scope: 'openid' })), { code: 'oauth_scope_missing' });
  await assert.rejects(add(s.browser({ mailbox: 'other@gmail.test' })), (e: Error & { code: string }) => e.code !== 'internal_error');
  s.oauth.answer = { refresh_token: null };
  await assert.rejects(add(s.browser()), { code: 'oauth_failed' });
  s.oauth.answer = {};
  await assert.rejects(add(s.browser({}, { method: 'device_code' })), { code: 'invalid_input' });
  const stop = new AbortController();
  await assert.rejects(add(s.browser({}, { signal: stop.signal, prompt: () => stop.abort() })), { code: 'oauth_failed' });
  const late = add(s.browser({}, { prompt: (p) => s.prompts.push(p) }));
  late.catch(() => {});
  while (s.prompts.at(-1)?.kind !== 'url' || s.prompts.length < 5) await tick();
  await s.clock.advance(5 * MINUTE);
  await assert.rejects(late, { code: 'timeout' });
  assert.deepEqual([s.services.accounts.list().length, s.credentials.items.size], [0, 0]);
  await assert.rejects(s.services.accounts.addOAuth({ ...s.input, mailboxes: ['trash'] }, s.browser()), { code: 'invalid_input' });
});

test('reauth keeps the account, refuses another mailbox and reuses the client secret', async (t) => {
  const s = await setup(t, 'gmail');
  await s.services.accounts.addOAuth(s.input, s.browser());
  const [before] = s.services.accounts.list();
  await assert.rejects(s.services.accounts.reauth('a', s.browser({ mailbox: 'other@gmail.test' })));
  assert.deepEqual(s.services.accounts.list(), [before]);
  const never = { clientSecret: () => assert.fail('asked for the secret') };
  await s.services.accounts.reauth('a', s.browser({}, never));
  const [after] = s.services.accounts.list();
  assert.notEqual(after!.generation, before!.generation);
  assert.equal((await s.bundle()).client_secret, s.oauth.clientSecret);
  // A lost bundle asks again.
  s.credentials.items.clear();
  await s.services.accounts.reauth('a', s.browser());
  assert.equal((await s.bundle()).client_secret, s.oauth.clientSecret);
  await assert.rejects(s.services.accounts.setPassword('a', new Secret('x')), { code: 'invalid_input' });
});

test('device code: pending, slow down and outages stretch the interval, a refusal ends it', async (t) => {
  const s = await setup(t, 'outlook');
  const start = async (id: string) => {
    const count = s.prompts.length;
    const done = s.services.accounts.addOAuth({ ...s.input, id }, s.browser({}, { method: 'device_code' }));
    done.catch(() => {});
    while (s.prompts.length === count) await tick();
    const prompt = s.prompts.at(-1)!;
    assert.ok(prompt.kind === 'device_code');
    return { done, code: prompt.userCode, prompt };
  };
  const polls = () => s.oauth.tokenRequests('urn:ietf:params:oauth:grant-type:device_code').length;
  const pass = async (seconds: number) => { await s.clock.advance(seconds * 1000); for (let i = 0; i < 50; i += 1) await tick(); await new Promise((r) => setTimeout(r, 20)); };

  const first = await start('a');
  assert.equal(first.prompt.verificationUri, 'https://microsoft.com/devicelogin');
  await pass(4); assert.equal(polls(), 0);
  await pass(1); assert.equal(polls(), 1);
  s.oauth.failDevice(first.code, 'slow_down');
  await pass(5); assert.equal(polls(), 2);
  await pass(9); assert.equal(polls(), 2);
  s.net.offline.add('https://login.microsoftonline.com');
  await pass(1);
  s.net.offline.clear();
  s.oauth.approveDevice(first.code, 'user@outlook.test');
  await pass(19); assert.equal(polls(), 2);
  await pass(1);
  await first.done;

  for (const [error, code] of [['authorization_declined', 'oauth_failed'], ['bad_verification_code', 'oauth_failed'], ['expired_token', 'timeout'], ['surprise', 'oauth_failed']] as const) {
    const next = await start('b');
    s.oauth.failDevice(next.code, error);
    await pass(5);
    await assert.rejects(next.done, { code }, error);
  }
  s.oauth.deviceAnswer = { expires_in: 7 };
  const short = await start('b');
  await pass(7);
  await assert.rejects(short.done, { code: 'timeout' });
  for (const verification_uri of ['http://microsoft.com/x', 'https://microsoft.com.evil.test/', 'https://microsoft.com:8443/', 'https://user@microsoft.com/', 'javascript:alert(1)']) {
    s.oauth.deviceAnswer = { verification_uri };
    await assert.rejects(s.services.accounts.addOAuth({ ...s.input, id: 'b' }, s.browser({}, { method: 'device_code', prompt: () => assert.fail('shown') })), { code: 'oauth_failed' });
  }
  // Both texts are printed, and the device code itself is a secret.
  for (const [user_code, query] of [['ABCD-1234', '?code=device-code-canary'], ['device-code-canary', '']]) {
    s.oauth.host.intercept = () => ({ json: { device_code: 'device-code-canary', user_code, verification_uri: `https://microsoft.com/devicelogin${query}`, expires_in: 60 } });
    await assert.rejects(s.services.accounts.addOAuth({ ...s.input, id: 'b' }, s.browser({}, { method: 'device_code', prompt: () => assert.fail('shown') })), { code: 'oauth_failed' });
  }
  assert.equal(s.services.accounts.list().length, 1);
});
