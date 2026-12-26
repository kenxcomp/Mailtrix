import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo, type LookupFunction } from 'node:net';
import test from 'node:test';
import { createHttpTransport } from '../../src/app/http.ts';
import type { HttpRequest, HttpTransport } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { readTokens, requestTokens, type OAuthClient } from '../../src/oauth/token-endpoint.ts';
import { createApiClient } from '../../src/providers/api-client.ts';
import { GMAIL } from '../../src/providers/gmail/errors.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeClock } from '../support/fakes.ts';

const signal = () => AbortSignal.timeout(5000);
async function serve(t: test.TestContext, server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server instanceof http.Server) server.closeAllConnections(); server.close(); });
  return (server.address() as AddressInfo).port;
}
const get = (url: string, more: Partial<HttpRequest> = {}): HttpRequest => ({ url, method: 'GET', headers: {}, maxResponseBytes: 1000, direct: true, ...more });

test('an answer keeps its exact bytes and is cut only when asked', async (t) => {
  const body = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.alloc(500, 0x61)]);
  const port = await serve(t, http.createServer((_req, res) => res.writeHead(302, { location: 'http://127.0.0.1:1/', 'x-a': 'b' }).end(body)));
  const send = createHttpTransport();
  const url = `http://127.0.0.1:${port}/`;
  const whole = await send(get(url), signal());
  assert.deepEqual([whole.status, whole.headers['x-a'], whole.truncated], [302, 'b', undefined]);
  assert.ok(body.equals(whole.bytes!));
  assert.equal((await send(get(url, { maxResponseBytes: 503 }), signal())).truncated, undefined);
  const cut = await send(get(url, { maxResponseBytes: 502, onLimit: 'truncate' }), signal());
  assert.equal(cut.truncated, true);
  assert.ok(body.subarray(0, 502).equals(cut.bytes!));
  await assert.rejects(send(get(url, { maxResponseBytes: 502 }), signal()), { code: 'protocol_error', requestSent: true });
});

test('a failure tells whether the request had been written', async (t) => {
  const send = createHttpTransport();
  const post = (port: number, scheme = 'http') => get(`${scheme}://127.0.0.1:${port}/`, { method: 'POST', body: 'x' });
  const drops = await serve(t, http.createServer((req) => { req.resume().on('end', () => req.socket.destroy()); }));
  await assert.rejects(send(post(drops), signal()), { code: 'network_error', requestSent: true });
  const hangs = await serve(t, http.createServer((req) => { req.resume(); }));
  await assert.rejects(send(post(hangs), AbortSignal.timeout(150)), { code: 'timeout', requestSent: true });
  await assert.rejects(send(post(hangs), AbortSignal.abort()), { code: 'timeout', requestSent: false });

  const closed = net.createServer();
  const port = await serve(t, closed);
  await new Promise((resolve) => closed.close(resolve));
  await assert.rejects(send(post(port), signal()), { code: 'network_error', requestSent: false });
  const secure = await serve(t, https.createServer(selfSignedCert()));
  await assert.rejects(send(post(secure, 'https'), signal()), { code: 'network_error', requestSent: false });
  // Accepts the connection, but never finishes the handshake.
  const silent = await serve(t, net.createServer((socket) => { t.after(() => socket.destroy()); }));
  await assert.rejects(send(post(silent, 'https'), AbortSignal.timeout(150)), { code: 'timeout', requestSent: false });
  await assert.rejects(send(get('http://127.0.0.1:1/', { headers: { a: 'b\r\nc' } }), signal()), { code: 'invalid_input', requestSent: false });
});

test('the caller learns when the request is written and when the answer begins', async (t) => {
  const events: string[] = [];
  const progress = { written: () => { events.push('written'); }, answered: ({ status, headers }: { status: number; headers: Record<string, string> }) => { events.push(`${status} ${headers['retry-after']}`); } };
  const stalls = await serve(t, http.createServer((req, res) => { req.resume().on('end', () => { res.writeHead(429, { 'retry-after': '7' }); res.write('x'); }); }));
  await assert.rejects(createHttpTransport()(get(`http://127.0.0.1:${stalls}/`, { method: 'POST', body: 'x', progress }), AbortSignal.timeout(300)), { code: 'timeout', requestSent: true });
  assert.deepEqual(events, ['written', '429 7']);
});

test('a mail or login service that asks to wait is understood when its answer breaks off', async (t) => {
  let status = 503;
  const port = await serve(t, http.createServer((req, res) => { req.resume().on('end', () => { res.writeHead(status, { 'retry-after': '120', 'content-length': '9' }); res.write('x', () => res.destroy()); }); }));
  const local: HttpTransport = (request, stop) => createHttpTransport()({ ...request, url: `http://127.0.0.1:${port}/` }, stop);
  const clock = new FakeClock();
  const stop = new AbortController();
  const tokens = { get: async () => new Secret('t'), replace: async () => new Secret('t') };
  const api = createApiClient(GMAIL, { http: local, clock, tokens, signal: stop.signal, timeoutMs: 5000 });
  const client: OAuthClient = { provider: 'gmail', tenant: null, clientId: 'c', clientSecret: null, slot: 's', policy: 'read_only' };
  const deps = { http: local, clock, redactor: createRedactor() };
  const requests = [() => api.get('https://gmail.googleapis.com/gmail/v1/users/me/profile'), async () => readTokens(deps, client, await requestTokens(deps, client, {}, stop.signal))];
  for (const request of requests) {
    for (const [answer, code] of [[503, 'network_error'], [429, 'rate_limited'], [408, 'timeout']] as const) {
      status = answer;
      await assert.rejects(request(), { code, retryAfterMs: 120_000 });
    }
    // Only the body could tell what these mean.
    for (status of [200, 400]) await assert.rejects(request(), { code: 'network_error', retryAfterMs: null });
  }
  stop.abort();
  for (const request of requests) await assert.rejects(request(), { code: 'timeout', retryAfterMs: null });
});

test('the guard refuses before a connection is made', async (t) => {
  let connections = 0;
  const server = http.createServer((_req, res) => res.end('reached'));
  server.on('connection', () => { connections += 1; });
  const port = await serve(t, server);
  const answers = new Map([['private.test', ['127.0.0.1']], ['mixed.test', ['8.8.8.8', '127.0.0.1']], ['mapped.test', ['::ffff:127.0.0.1']]]);
  const lookup = ((hostname, options, callback) => {
    const all = (answers.get(hostname) ?? []).map((address) => ({ address, family: net.isIP(address) }));
    if (options.all) callback(null, all); else callback(null, all[0]!.address, all[0]!.family);
  }) as LookupFunction;
  const send = createHttpTransport({ lookup });
  for (const host of ['private.test', 'mixed.test', 'mapped.test', '127.0.0.1', '[::1]', '0x7f.1']) {
    await assert.rejects(send(get(`http://${host}:${port}/`, { guard: 'public', direct: false }), signal()), { code: 'channel_rejected', requestSent: false }, host);
  }
  assert.equal(connections, 0);
  assert.equal((await send(get(`http://private.test:${port}/`), signal())).body, 'reached');
});
