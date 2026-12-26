import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { AUTHORIZE_PARAMS, OAUTH_SCOPES, oauthEndpoints } from '../../src/domain/contracts/oauth.ts';
import { GMAIL_SCOPE, GRAPH_SCOPE } from '../support/fake-oauth.ts';
import { eventually } from '../support/system.ts';
import { bounded } from './harness.ts';
import { vendorRig } from './vendor-harness.ts';

for (const provider of ['gmail', 'outlook'] as const) {
  test(`OAUTH-01 ${provider} exchanges exactly the authorized PKCE parameters`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await (provider === 'gmail' ? r.gmail() : r.graph());
    const { authorize, page } = await r.add(oauth, api.address);
    assert.equal(authorize.origin + authorize.pathname, oauthEndpoints(provider, null).authorize);
    const exchange = oauth.tokenRequests('authorization_code');
    assert.equal(exchange.length, 1);
    const verifier = exchange[0]!.get('code_verifier')!;
    assert.match(verifier, /^[A-Za-z0-9._~-]{43,128}$/);
    const redirectUri = authorize.searchParams.get('redirect_uri')!;
    const redirect = new URL(redirectUri);
    assert.equal(redirect.origin, `http://${provider === 'gmail' ? '127.0.0.1' : 'localhost'}:${redirect.port}`);
    assert.equal(redirect.pathname + redirect.search + redirect.hash, '/');
    const state = authorize.searchParams.get('state')!;
    assert.ok(Buffer.from(state, /^[0-9a-f]{64}$/i.test(state) ? 'hex' : 'base64url').length >= 32);
    const scope = OAUTH_SCOPES[provider].requested;
    const exact = (params: URLSearchParams, expected: Record<string, string>) =>
      assert.deepEqual([...params].sort(), Object.entries(expected).sort());
    exact(authorize.searchParams, {
      response_type: 'code', client_id: 'client-fixture', redirect_uri: redirectUri, scope, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', login_hint: api.address, ...AUTHORIZE_PARAMS[provider],
    });
    exact(exchange[0]!, {
      grant_type: 'authorization_code', code: page.redirect.searchParams.get('code')!, redirect_uri: redirectUri,
      client_id: 'client-fixture', code_verifier: verifier,
      ...(provider === 'gmail' ? { client_secret: oauth.clientSecret! } : { scope }),
    });
    assert.equal(r.services.accounts.list().length, 1);
  });
}

function callback(url: URL, host = url.host, method = 'GET') {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = http.request(url, { method, headers: { host }, agent: false }, (response) => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk: string) => { body += chunk; });
      response.on('end', () => resolve({ body, status: response.statusCode }));
    });
    request.on('error', reject);
    request.end();
  });
}

for (const ending of ['decline', 'timeout', 'abort'] as const) {
  test(`OAUTH-02 foreign callbacks are inert and ${ending} closes the listener`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    const abort = new AbortController();
    t.after(() => abort.abort());
    const authorize = Promise.withResolvers<string>();
    const pending = r.services.accounts.addOAuth(r.input(oauth, api.address), {
      method: 'loopback', signal: abort.signal, prompt(p) { if (p.kind === 'url') authorize.resolve(p.url); },
    });
    const rejected = assert.rejects(pending, { code: ending === 'timeout' ? 'timeout' : 'oauth_failed' });
    const url = await Promise.race([authorize.promise, rejected.then(() => assert.fail('login ended before callback'))]);
    const valid = oauth.redirectFor(url);
    const wrongState = new URL(valid);
    wrongState.searchParams.set('state', 'foreign-state');
    const wrongPath = new URL(valid);
    wrongPath.pathname = '/foreign-path';
    const repeated = new URL(valid);
    repeated.searchParams.append('code', 'foreign-code');
    const foreign = new URL('/', valid);
    const invalid = [
      await callback(wrongState), await callback(wrongPath), await callback(repeated),
      await callback(valid, 'foreign.example.test'), await callback(foreign, foreign.host, 'POST'),
    ];
    for (const { status, body } of invalid) {
      assert.equal(status, 400);
      assert.doesNotMatch(body, /foreign-|code-[0-9a-f-]+/);
    }
    assert.equal(oauth.tokenRequests().length, 0);
    if (ending === 'decline') await callback(oauth.redirectFor(url, { error: 'access_denied' }));
    if (ending === 'timeout') await r.clock.advance(300_000);
    if (ending === 'abort') abort.abort();
    await rejected;
    await assert.rejects(callback(valid), { code: 'ECONNREFUSED' });
    assert.deepEqual(r.services.accounts.list(), []);
    assert.equal(r.credentials.items.size, 0);
  });
}

for (const reason of ['authorization_declined', 'bad_verification_code', 'expired_token', 'unknown_vendor_error', 'foreign', 'deadline', 'approve'] as const) {
  test(`OAUTH-03 device flow handles ${reason} with clock-driven polling`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    oauth.deviceAnswer = { interval: 2, expires_in: 60, message: 'vendor-message-canary',
      ...(reason === 'foreign' ? { verification_uri: 'https://foreign.example.test/device' } : {}) };
    let sleeps = 0;
    const sleep = r.clock.sleep.bind(r.clock);
    r.clock.sleep = (ms, signal) => { sleeps += 1; return sleep(ms, signal); };
    const offered = Promise.withResolvers<string>();
    const abort = new AbortController();
    t.after(() => abort.abort());
    let userCode: string | undefined;
    const login = r.services.accounts.addOAuth(r.input(oauth, api.address), {
      method: 'device_code', signal: abort.signal, prompt(p) {
        assert.equal(p.kind, 'device_code');
        assert.doesNotMatch(JSON.stringify(p), /vendor-message-canary/);
        userCode = p.userCode;
        offered.resolve(p.userCode);
      },
    });
    if (reason === 'foreign') {
      await assert.rejects(login, { code: 'oauth_failed' });
      assert.equal(userCode, undefined);
      assert.equal(oauth.tokenRequests().length, 0);
      return;
    }
    const outcome = reason === 'approve' ? login : assert.rejects(login, { code: reason === 'deadline' || reason === 'expired_token' ? 'timeout' : 'oauth_failed' });
    void outcome.catch(() => {});
    const code = await Promise.race([offered.promise, outcome.then(() => assert.fail('device flow ended before prompt'))]);
    const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
    if (reason === 'approve') {
      const polls = () => oauth.host.requests.filter(({ body }) => new URLSearchParams(body).get('grant_type') === deviceGrant);
      const firstAt = r.clock.now().getTime();
      // A poll is over when the flow waits again. Time that passes before that would not wake it.
      const waitsAfter = (count: number) => eventually(() => polls().length === count && sleeps === count + 1);
      await r.clock.advance(2000);
      await waitsAfter(1);
      oauth.failDevice(code, 'slow_down');
      await r.clock.advance(2000);
      await waitsAfter(2);
      oauth.host.intercept = ({ body }) => {
        if (new URLSearchParams(body).get('grant_type') !== deviceGrant) return;
        oauth.host.intercept = () => undefined;
        return 'drop';
      };
      await r.clock.advance(7000);
      await waitsAfter(3);
      oauth.approveDevice(code, api.address);
      await r.clock.advance(13_999);
      assert.equal(polls().length, 3);
      await r.clock.advance(1);
      await outcome;
      assert.deepEqual(polls().map(({ at }) => at - firstAt), [2000, 4000, 11_000, 25_000]);
      assert.equal(r.services.accounts.list().length, 1);
    } else {
      if (reason === 'deadline') await r.clock.advance(60_000);
      else {
        oauth.failDevice(code, reason);
        await r.clock.advance(2000);
      }
      await outcome;
      assert.deepEqual(r.services.accounts.list(), []);
      assert.equal(r.credentials.items.size, 0);
    }
  });
}

for (const provider of ['gmail', 'outlook'] as const) {
  const required = provider === 'gmail' ? GMAIL_SCOPE : GRAPH_SCOPE;
  const forbidden = provider === 'gmail' ? 'https://www.googleapis.com/auth/GMAIL.MODIFY' : 'HTTPS://GRAPH.MICROSOFT.COM/MAIL.READWRITE';
  for (const mode of ['missing scope', 'write scope', 'unknown scope', 'missing refresh'] as const) {
    test(`OAUTH-04 ${provider} refuses ${mode} before storage`, bounded, async (t) => {
      const r = vendorRig(t);
      const { oauth, api } = await (provider === 'gmail' ? r.gmail() : r.graph());
      if (mode === 'missing refresh') oauth.answer.refresh_token = null;
      const scope = mode === 'missing scope' ? 'openid' : mode === 'write scope' ? `${required} ${forbidden}`
        : mode === 'unknown scope' ? `${required} MiXeD.UnKnOwN` : required;
      await assert.rejects(r.add(oauth, api.address, {}, { scope }), { code: mode === 'missing refresh' ? 'oauth_failed' : 'oauth_scope_missing' });
      assert.deepEqual(r.services.accounts.list(), []);
      assert.equal(r.credentials.items.size, 0);
      assert.deepEqual(r.rows('SELECT ref FROM credential_refs'), []);
    });
  }
  test(`OAUTH-04 ${provider} reauthorization cannot switch mailbox`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await (provider === 'gmail' ? r.gmail() : r.graph());
    if (provider === 'gmail') {
      api.host.intercept = ({ headers, url }) => {
        if (oauth.mailboxOf(headers.authorization) === 'different@example.test' && url.pathname.endsWith('/profile')) {
          return { json: { emailAddress: 'different@example.test', historyId: '50', messagesTotal: 0, threadsTotal: 0 } };
        }
      };
      await assert.rejects(r.add(oauth, api.address, {}, { mailbox: 'different@example.test' }), { code: 'oauth_failed' });
      assert.deepEqual(r.services.accounts.list(), []);
      assert.equal(r.credentials.items.size, 0);
    }
    await r.add(oauth, api.address);
    const before = r.rows('SELECT * FROM accounts');
    const stored = [...r.credentials.items];
    if (provider === 'outlook') api.host.intercept = ({ headers, url }) => {
      if (oauth.mailboxOf(headers.authorization) === 'different@example.test' && /mailFolders\//i.test(url.pathname)) {
        return { json: { id: 'other-inbox-id', displayName: 'Inbox' } };
      }
    };
    await assert.rejects(r.reauth(oauth, provider, { mailbox: 'different@example.test' }), { code: 'oauth_failed' });
    assert.deepEqual(r.rows('SELECT * FROM accounts'), before);
    assert.deepEqual([...r.credentials.items], stored);
  });
}

test('OAUTH-04 Outlook uses the selected tenant and rejects malformed tenants', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  const tenants = ['common', 'consumers', 'organizations', '32be201b-775d-4076-97fe-3b289ee25f2a', 'my.example.test'];
  for (const [index, tenant] of tenants.entries()) {
    const { authorize } = await r.add(oauth, api.address, { id: `tenant-${index}`, tenant });
    assert.equal(authorize.pathname, `/${tenant}/oauth2/v2.0/authorize`);
    assert.equal(oauth.host.requests.at(-1)?.url.pathname, `/${tenant}/oauth2/v2.0/token`);
  }
  const count = oauth.host.requests.length;
  await assert.rejects(r.add(oauth, api.address, { id: 'bad', tenant: 'common/evil' }), { code: 'invalid_input' });
  assert.equal(oauth.host.requests.length, count);
});

test('OAUTH-04 accepted Mail.Read spelling is case-insensitive with the documented resource prefix', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address, {}, { scope: 'HTTPS://GRAPH.MICROSOFT.COM/mAiL.rEaD OFFLINE_ACCESS User.Read' });
  assert.equal(r.services.accounts.list().length, 1);
});
