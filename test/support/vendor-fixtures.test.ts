import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HttpRequest } from '../../src/domain/ports.ts';
import { matchVendorRequest } from '../../src/domain/contracts/vendor-requests.ts';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import { selfSignedCert } from './certs.ts';
import { FakeChannels, FEISHU_URL, WEBHOOK_URL } from './fake-channels.ts';
import { FakeGmail } from './fake-gmail.ts';
import { FakeGraph } from './fake-graph.ts';
import { FakeImapServer } from './fake-imap.ts';
import { FakeOAuth, GMAIL_SCOPE, GRAPH_SCOPE } from './fake-oauth.ts';
import { FakeClock, MemoryCredentialStore } from './fakes.ts';
import { lockableKeychain, ScriptedProbe } from './lockable-keychain.ts';
import { mail } from './mail.ts';
import { createPhase1Home } from './phase1-home.ts';
import { NOT_MACOS, tempDir } from './system.ts';
import { VendorNet } from './vendor-net.ts';

const signal = () => AbortSignal.timeout(5000);

function client(net: VendorNet, token: () => string) {
  return async (url: string, headers: Record<string, string> = {}) => {
    const request: HttpRequest = { url, method: 'GET', headers: { authorization: `Bearer ${token()}`, ...headers }, maxResponseBytes: 1e7, direct: false };
    const answer = await net.transport(request, signal());
    return { ...answer, json: answer.headers['content-type'] === 'application/json' ? JSON.parse(answer.body) as any : null };
  };
}
async function setup(t: TestContext) { const clock = new FakeClock(); return { clock, net: new VendorNet(t, clock) }; }

test('FIXTURE-03 the fake logins check PKCE, client, secret and redirect, and refresh', async (t) => {
  const { clock, net } = await setup(t);
  for (const provider of ['gmail', 'outlook'] as const) {
    const oauth = await FakeOAuth.start(net, provider, clock);
    const seen: string[] = [];
    const receiver = http.createServer((req, res) => { seen.push(req.url ?? ''); res.end('fixed'); });
    receiver.listen(0, provider === 'gmail' ? '127.0.0.1' : 'localhost');
    await once(receiver, 'listening');
    t.after(() => { receiver.close(); });
    const redirect = `http://${provider === 'gmail' ? '127.0.0.1' : 'localhost'}:${(receiver.address() as AddressInfo).port}/`;
    const verifier = 'v'.repeat(43);
    const authorize = new URL(provider === 'gmail' ? 'https://accounts.google.com/o/oauth2/v2/auth' : 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    const scope = provider === 'gmail' ? GMAIL_SCOPE : `${GRAPH_SCOPE} offline_access`;
    for (const [name, value] of Object.entries({
      response_type: 'code', client_id: 'c', redirect_uri: redirect, scope, state: 's', code_challenge_method: 'S256', login_hint: 'me@x.test',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })) authorize.searchParams.set(name, value);
    const page = await oauth.browse(authorize.href);
    assert.deepEqual([page.status, page.body, seen.length], [200, 'fixed', 1]);
    const tokenUrl = provider === 'gmail' ? 'https://oauth2.googleapis.com/token' : 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
    const post = async (form: Record<string, string>) => {
      const answer = await net.transport({ url: tokenUrl, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), maxResponseBytes: 1e5, direct: false }, signal());
      return { status: answer.status, json: JSON.parse(answer.body) as Record<string, string> };
    };
    const secret: Record<string, string> = provider === 'gmail' ? { client_secret: oauth.clientSecret! } : {};
    const exchange = { grant_type: 'authorization_code', client_id: 'c', redirect_uri: redirect, code: page.redirect.searchParams.get('code')!, code_verifier: verifier, ...secret };
    const tokens = await post(exchange);
    assert.equal(tokens.status, 200, JSON.stringify(tokens.json));
    assert.equal(oauth.mailboxOf(`Bearer ${tokens.json['access_token']}`), 'me@x.test');
    assert.equal((await post(exchange)).json['error'], 'invalid_grant', 'a code works once');
    const refreshed = await post({ grant_type: 'refresh_token', client_id: 'c', refresh_token: tokens.json['refresh_token']!, ...secret });
    assert.equal(refreshed.status, 200);
    assert.equal('refresh_token' in refreshed.json, provider === 'outlook');
    oauth.revoke('me@x.test');
    assert.equal((await post({ grant_type: 'refresh_token', client_id: 'c', refresh_token: tokens.json['refresh_token']!, ...secret })).json['error'], 'invalid_grant');
    assert.equal(oauth.redirectFor(authorize.href, { error: 'access_denied' }).searchParams.get('error'), 'access_denied');
  }
  assert.deepEqual(net.escaped, []);
});

test('FIXTURE-04 the fake Gmail API lists, pages, reports changes and expires', async (t) => {
  const { clock, net } = await setup(t);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const gmail = await FakeGmail.start(net, oauth, clock);
  const get = client(net, () => token);
  const token = oauth.issue(gmail.address).access_token;
  const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const [old, first, second] = [clock.now().getTime() - 20 * 86_400_000, clock.now().getTime() - 2000, clock.now().getTime() - 1000]
    .map((at) => gmail.deliver(mail({ subject: `at ${at}` }), { receivedAt: new Date(at) }));
  const start = (await get(`${base}/profile`)).json.historyId as string;
  gmail.pageSize.messages = 1;
  const list = `${base}/messages?labelIds=INBOX&q=after:${Math.floor(clock.now().getTime() / 1000) - 86_400}`;
  const one = (await get(list)).json;
  gmail.deliver(mail());
  const two = (await get(`${list}&pageToken=${one.nextPageToken}`)).json;
  assert.deepEqual([one.messages[0].id, two.messages[0].id, two.nextPageToken], [second!.id, first!.id, undefined]);
  gmail.trash(first!.id);
  gmail.remove(old!.id);
  gmail.pageSize.history = 2;
  const page = (await get(`${base}/history?startHistoryId=${start}`)).json;
  const rest = (await get(`${base}/history?startHistoryId=${start}&pageToken=${page.nextPageToken}`)).json;
  assert.deepEqual([page.history.length, rest.history.length, rest.nextPageToken], [2, 2, undefined]);
  const raw = (await get(`${base}/messages/${second!.id}?format=raw&fields=raw`)).json;
  assert.deepEqual([Object.keys(raw), Buffer.from(raw.raw, 'base64url').equals(second!.raw)], [['raw'], true]);
  assert.equal((await get(`${base}/messages/${old!.id}?format=minimal`)).status, 404);
  gmail.expireHistory();
  assert.equal((await get(`${base}/history?startHistoryId=${start}`)).status, 404);
  oauth.expireAccess();
  const refused = await get(`${base}/profile`);
  assert.deepEqual([refused.status, refused.headers['date']], [401, clock.now().toUTCString()]);
});

test('FIXTURE-05 the fake Graph API runs a delta round per folder and expires', async (t) => {
  const { clock, net } = await setup(t);
  const oauth = await FakeOAuth.start(net, 'outlook', clock);
  const graph = await FakeGraph.start(net, oauth, clock);
  const token = oauth.issue(graph.address).access_token;
  const get = client(net, () => token);
  const [a, b, c] = [graph.deliver(mail()), graph.deliver(mail()), graph.deliver(mail())];
  const archive = [...graph.folders.values()].find((f) => f.wellKnown === 'archive')!;
  const first = (await get(`https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$select=isRead,parentFolderId`, { prefer: 'odata.maxpagesize=2' })).json;
  assert.deepEqual(first.value.map((m: { id: string }) => m.id), [a.id, b.id]);
  assert.deepEqual(Object.keys(first.value[0]).sort(), ['@odata.etag', 'id', 'isRead', 'parentFolderId']);
  assert.deepEqual(matchVendorRequest('outlook', 'GET', first['@odata.nextLink']), { kind: 'graph.delta', id: graph.inbox.id });
  graph.move(a.id, archive.id);
  graph.update(b.id, { isRead: true });
  const second = (await get(first['@odata.nextLink'], { prefer: 'odata.maxpagesize=2' })).json;
  assert.deepEqual([second.value.map((m: { id: string }) => m.id), second['@odata.nextLink']], [[c.id], undefined]);
  graph.linkForm = 'segments';
  const changes = (await get(second['@odata.deltaLink'])).json;
  assert.deepEqual(changes.value, [{ id: a.id, '@removed': { reason: 'deleted' } }, { id: b.id, isRead: true }]);
  assert.deepEqual(matchVendorRequest('outlook', 'GET', changes['@odata.deltaLink']), { kind: 'graph.delta', id: graph.inbox.id });
  assert.deepEqual((await get(changes['@odata.deltaLink'])).json.value, []);
  const source = await get(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(b.id)}/$value`);
  assert.equal(source.body, b.raw.toString());
  assert.equal((await get(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(a.id)}?$select=parentFolderId`)).json.parentFolderId, archive.id);
  const folders = (await get("https://graph.microsoft.com/v1.0/me/mailFolders?$top=250&$filter=displayName eq 'Archive'")).json.value;
  assert.deepEqual(folders.map((f: { id: string }) => f.id), [archive.id]);
  graph.expireDelta();
  assert.equal((await get(changes['@odata.deltaLink'])).status, 410);
});

test('FIXTURE-06 the net routes services by origin and lets nothing else out', async (t) => {
  const { net } = await setup(t);
  const channels = await FakeChannels.start(net);
  const post = (url: string) => net.transport({ url, method: 'POST', headers: {}, body: '{}', maxResponseBytes: 1e4, direct: true, guard: 'public' }, signal());
  assert.equal((await post(WEBHOOK_URL)).status, 204);
  assert.equal(JSON.parse((await post(FEISHU_URL)).body).code, 0);
  assert.equal((await post('https://api.telegram.org/botwrong/sendMessage')).status, 401);
  assert.equal(channels.webhook.requests[0]?.url.href, WEBHOOK_URL);
  assert.equal(net.sent[0]?.guard, 'public');
  await assert.rejects(post('https://example.com/'), { code: 'network_error' });
  assert.deepEqual(net.escaped, ['POST https://example.com']);
  for (const reply of ['drop', 'cut'] as const) {
    channels.webhook.intercept = () => reply;
    await assert.rejects(post(WEBHOOK_URL), { code: 'network_error' }, reply);
  }
  net.offline.add('https://api.telegram.org');
  await assert.rejects(post('https://api.telegram.org/x'), { code: 'network_error', requestSent: false });
});

test('FIXTURE-07 the request list accepts reads of the documented paths only', () => {
  const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const graph = 'https://graph.microsoft.com/v1.0/me';
  assert.equal(matchVendorRequest('gmail', 'GET', `${gmail}/messages/18ab?format=raw`)?.id, '18ab');
  assert.equal(matchVendorRequest('outlook', 'GET', `${graph}/mailfolders('a%2Fb')/messages/delta?x`)?.id, 'a/b');
  assert.equal(matchVendorRequest('outlook', 'GET', `${graph}/messages/a%3D/$value`)?.kind, 'graph.source');
  for (const [provider, method, url] of [
    ['gmail', 'POST', `${gmail}/messages/18ab`], ['gmail', 'GET', `${gmail}/messages/send`], ['gmail', 'GET', `${gmail}/messages/18ab/modify`], ['gmail', 'GET', `${gmail}/drafts`],
    ['gmail', 'GET', 'https://gmail.googleapis.com.evil.test/gmail/v1/users/me/profile'], ['gmail', 'GET', 'http://gmail.googleapis.com/gmail/v1/users/me/profile'],
    ['outlook', 'GET', 'https://graph.microsoft.com:8443/v1.0/me/messages/a'], ['outlook', 'GET', 'https://user@graph.microsoft.com/v1.0/me/messages/a'],
    ['outlook', 'GET', `${graph}/messages/%2e%2e/$value`], ['outlook', 'GET', `${graph}/sendMail`], ['outlook', 'GET', `${graph}/mailFolders('a')('b')/messages/delta`], ['outlook', 'GET', 'nonsense'],
  ] as const) assert.equal(matchVendorRequest(provider, method, url), null, url);
});

test('FIXTURE-08 the Phase 1 home is a consistent version 1 database that the migration accepts', async (t) => {
  const cert = selfSignedCert();
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const clock = new FakeClock();
  const home = join(tempDir(t), 'home');
  const { connect, tables } = createPhase1Home(home, server, cert.cert, clock.now(), new MemoryCredentialStore());
  assert.deepEqual([tables['messages']?.length, tables['notifications']?.length, tables['audit_log']?.length], [7, 6, 5]);
  const db = connect();
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get()?.['user_version'], 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  // Exactly what the runner has to do for `rebuildsTables`.
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  db.exec(MIGRATIONS[1]!.sql);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec('COMMIT; PRAGMA foreign_keys=ON');
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.['integrity_check'], 'ok');
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM accounts').get()?.['n'], 2);
  assert.deepEqual(db.prepare("SELECT dedup_key, state FROM notifications WHERE kind = 'message' ORDER BY id").all().map((r) => `${r['dedup_key']} ${r['state']}`),
    ['message:4:native sent', 'message:5:native sent', 'message:6:native pending']);
  assert.equal(db.prepare("SELECT dedup_key FROM notifications WHERE kind = 'system'").get()?.['dedup_key'], 'auth:revoked:gen-revoked:native');
  assert.deepEqual({ ...db.prepare('SELECT id, content, enabled, account_ids, credential_ref FROM notifier_channels').get() }, { id: 'native', content: 'full', enabled: 1, account_ids: null, credential_ref: null });
  assert.throws(() => db.exec("UPDATE accounts SET provider = 'gmail' WHERE id = 'primary'"), /CHECK/);
  assert.throws(() => db.exec("INSERT INTO accounts (id, generation, credential_ref, label, provider, address, created_at, oauth_client_id) SELECT 'o', 'g', ref, 'l', 'outlook', 'a@b', 0, 'c' FROM credential_refs LIMIT 1"), /CHECK/);
  db.exec("DELETE FROM accounts WHERE id = 'primary'");
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.['n'], 0);
  assert.throws(() => db.exec('DELETE FROM audit_log'), /append-only/);
});

test('FIXTURE-09 a lockable keychain records and refuses item commands while it is locked', { skip: NOT_MACOS }, async (t) => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const keychain = lockableKeychain(t);
  const item = ['find-generic-password', '-s', 'x', '-a', 'y', '-w', keychain.path];
  assert.equal(spawnSync(keychain.securityPath, item).status, 44);
  keychain.lock();
  assert.equal(spawnSync(keychain.securityPath, item).status, 36);
  keychain.unlock();
  execFileSync(keychain.securityPath, ['add-generic-password', '-s', 'x', '-a', 'y', '-w', 'z', keychain.path]);
  assert.equal(keychain.itemCommands().length, 3);
  const scripted = new ScriptedProbe();
  scripted.script.push('locked', 'error');
  assert.equal(await scripted.probe('k', signal()), false);
  await assert.rejects(scripted.probe('k', signal()));
  assert.equal(await scripted.probe('k', signal()), true);
});
