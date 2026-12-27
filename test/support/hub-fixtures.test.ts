import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import tls from 'node:tls';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { isGraphUploadAddress, matchVendorRequest, matchVendorWrite } from '../../src/domain/contracts/vendor-requests.ts';
import type { HttpRequest } from '../../src/domain/ports.ts';
import { payloadHash } from '../../src/approval/hash.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { selfSignedCert } from './certs.ts';
import { FakeGmail } from './fake-gmail.ts';
import { FakeGraph } from './fake-graph.ts';
import { FakeImapServer } from './fake-imap.ts';
import { FakeOAuth } from './fake-oauth.ts';
import { FakeSmtpServer } from './fake-smtp.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from './fakes.ts';
import { mail } from './mail.ts';
import { createPhase3Home, PHASE3 } from './phase3-home.ts';
import { tempDir } from './system.ts';
import { VendorNet } from './vendor-net.ts';

const cert = selfSignedCert();
const MIB = 1024 * 1024;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Lines of base64, as an attachment has them. */
const large = (bytes: number) => Buffer.from(`Subject: large\r\n\r\n${'QUJD'.repeat(19)}\r\n`.padEnd(100, 'x') + `${'QUJD'.repeat(19)}\r\n`.repeat(Math.ceil(bytes / 78)));

test('FIXTURE-19 the fake SMTP server takes a large message, announces a limit and can read slowly', async (t) => {
  const server = await FakeSmtpServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const send = (raw: Buffer, options: object = {}) => {
    const transport = nodemailer.createTransport({ host: server.host, port: server.port, secure: true, auth: { user: server.user, pass: server.password }, tls: { ca: cert.cert, checkServerIdentity: () => undefined }, ...options });
    return transport.sendMail({ envelope: { from: 'a@example.test', to: ['b@example.test'] }, raw }).finally(() => transport.close());
  };
  const source = large(28 * MIB);
  await send(source);
  assert.equal(sha256(server.deliveries[0]!.data), sha256(source));
  assert.doesNotMatch(server.commands.find((c) => c.name === 'MAIL')!.line, /SIZE/);

  server.sizeLimit = 1000;
  const socket = tls.connect({ host: server.host, port: server.port, ca: cert.cert, checkServerIdentity: () => undefined });
  t.after(() => socket.destroy());
  let said = '';
  socket.on('data', (chunk) => { said += String(chunk); });
  socket.write(`EHLO x\r\nAUTH PLAIN ${Buffer.from(`\0${server.user}\0${server.password}`).toString('base64')}\r\nMAIL FROM:<a@example.test> SIZE=1001\r\nMAIL FROM:<a@example.test> SIZE=1000\r\nQUIT\r\n`);
  await once(socket, 'end');
  assert.deepEqual([/^250-SIZE 1000\r$/m.test(said), said.match(/^(552|250 ok)/gm)], [true, ['552', '250 ok']]);
  server.fault = ({ name }) => { if (name === 'MAIL') server.sizeLimit = 1000; if (name === 'EHLO') server.sizeLimit = null; return undefined; };
  await assert.rejects(send(large(2000)), { responseCode: 552 });
  assert.deepEqual([server.commands.at(-1)!.name, server.deliveries.length], ['MESSAGE', 1], 'after the text');
  server.fault = () => undefined;
  server.sizeLimit = 5 * MIB;
  const seen: number[] = [];
  server.onText = async (bytes) => { seen.push(bytes); await new Promise((resolve) => setTimeout(resolve, 1)); };
  await send(large(2 * MIB));
  assert.ok(seen.length > 10 && seen.every((bytes, index) => index === 0 || bytes > seen[index - 1]!));
  assert.equal(server.deliveries.length, 2);
});

test('FIXTURE-20 the fake IMAP server stores a large message, gives it in pieces and can limit it', async (t) => {
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const open = async () => {
    const client = new ImapFlow({ host: server.host, port: server.port, secure: true, auth: { user: server.user, pass: server.password }, logger: false, tls: { ca: cert.cert, checkServerIdentity: () => undefined } });
    client.on('error', () => {});
    t.after(() => client.close());
    await client.connect();
    return client;
  };
  let client = await open();
  const source = large(20 * MIB);
  await client.append('INBOX', source, []);
  await client.mailboxOpen('INBOX', { readOnly: true });
  const pieces: Buffer[] = [];
  for (let start = 0; ; start += 4 * MIB) {
    const row = await client.fetchOne('1', { uid: true, source: { start, maxLength: 4 * MIB } }, { uid: true });
    assert.ok(row && row.source);
    pieces.push(row.source);
    if (row.source.length < 4 * MIB) break;
  }
  assert.deepEqual([pieces.length, sha256(Buffer.concat(pieces))], [6, sha256(source)]);
  server.appendLimit = 1000;
  client = await open();
  assert.equal(client.capabilities.get('APPENDLIMIT'), 1000);
  await client.append('INBOX', large(2000), []).catch(() => {});
  assert.equal(server.inbox.messages.length, 1);
});

async function api(t: TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const ask = async (method: HttpRequest['method'], url: string, headers: Record<string, string>, body?: string | Uint8Array) => {
    const answer = await net.transport({ url, method, headers, ...(body === undefined ? {} : { body }), maxResponseBytes: 64 * MIB, direct: false }, AbortSignal.timeout(20_000));
    return { status: answer.status, headers: answer.headers, json: answer.body === '' ? null : JSON.parse(answer.body) as any };
  };
  return { clock, net, ask };
}

test('FIXTURE-21 the fake Gmail API takes an upload in two parts, keeps its thread and limits the other way', async (t) => {
  const { clock, net, ask } = await api(t);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const gmail = await FakeGmail.start(net, oauth, clock);
  const token = (scope: string) => ({ authorization: `Bearer ${oauth.issue(gmail.address, 'c', `https://www.googleapis.com/auth/${scope}`).access_token}` });
  const upload = (path: string, resource: object, mime: Buffer, headers = token('gmail.modify')) => ask('POST', `https://gmail.googleapis.com/upload/gmail/v1/users/me/${path}`, { ...headers, 'content-type': 'multipart/related; boundary=b1' },
    Buffer.concat([Buffer.from(`--b1\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(resource)}\r\n--b1\r\nContent-Type: message/rfc822\r\n\r\n`), mime, Buffer.from('\r\n--b1--\r\n')]));
  const first = gmail.deliver(mail());
  const source = large(27 * MIB);
  assert.equal((await upload('messages/send?uploadType=multipart', { threadId: first.threadId }, source)).json.threadId, first.threadId);
  assert.equal(sha256(gmail.sent[0]!.raw), sha256(source));
  assert.equal((await upload('drafts?uploadType=multipart', { message: {} }, source)).status, 200);
  assert.deepEqual([gmail.drafts.length, gmail.ways], [1, ['upload', 'upload']]);
  assert.equal((await upload('messages/send?uploadType=media', {}, source)).status, 400);
  assert.equal((await upload('messages/send?uploadType=multipart', { threadId: 'ffff' }, source)).status, 404);
  assert.equal((await upload('messages/send?uploadType=multipart', {}, source, token('gmail.readonly'))).status, 403);
  assert.equal((await upload('messages/send?uploadType=multipart', {}, large(36 * MIB))).status, 413);
  const inline = (mime: Buffer) => ask('POST', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { ...token('gmail.modify'), 'content-type': 'application/json' }, JSON.stringify({ raw: mime.toString('base64url') }));
  assert.deepEqual([(await inline(large(4 * MIB))).status, (await inline(large(5 * MIB))).status, gmail.ways.at(-1)], [200, 413, 'inline']);
});

test('FIXTURE-22 the fake Graph API takes files for a draft, by their size, and sends or removes it', async (t) => {
  const { clock, net, ask } = await api(t);
  const oauth = await FakeOAuth.start(net, 'outlook', clock);
  const graph = await FakeGraph.start(net, oauth, clock);
  const scopes = (...names: string[]) => ({ authorization: `Bearer ${oauth.issue(graph.address, 'c', names.map((name) => `https://graph.microsoft.com/${name}`).join(' ')).access_token}` });
  const all = scopes('Mail.ReadWrite', 'Mail.Send');
  const base = 'https://graph.microsoft.com/v1.0/me';
  const mime = Buffer.from('From: user@outlook.test\r\nTo: Ann <ann@example.test>\r\nCc: b@example.test\r\nSubject: large\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n<p>Hi</p>\r\n');
  const make = async () => (await ask('POST', `${base}/messages`, { ...all, 'content-type': 'text/plain' }, mime.toString('base64'))).json;
  const post = (url: string, body: object, headers = all) => ask('POST', url, { ...headers, 'content-type': 'application/json' }, JSON.stringify(body));
  const at = (id: string, rest = '') => `${base}/messages/${encodeURIComponent(id)}${rest}`;
  const file = (name: string, bytes: Buffer) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name, contentType: 'application/pdf', contentBytes: bytes.toString('base64') });
  const session = (name: string, size: number) => ({ AttachmentItem: { attachmentType: 'file', name, size, contentType: 'application/zip' } });

  assert.equal((await ask('POST', `${base}/sendMail`, { ...all, 'content-type': 'text/plain' }, large(4 * MIB).toString('base64'))).status, 413);
  const draft = await make();
  assert.deepEqual([draft.subject, draft.from.emailAddress.address, draft.toRecipients[0].emailAddress, draft.ccRecipients.length, draft.body.contentType, draft.isDraft], ['large', 'user@outlook.test', { name: 'Ann', address: 'ann@example.test' }, 1, 'html', true]);
  assert.match(draft.body.content, /^<html><head>[^]*<p>Hi<\/p>/, 'Exchange writes the body anew');
  const small = Buffer.alloc(2_999_999, 'a');
  const added = await post(at(draft.id, '/attachments'), file('a.pdf', small));
  assert.deepEqual([added.status, added.json.name, added.json.size > small.length], [201, 'a.pdf', true]);
  assert.equal((await post(at(draft.id, '/attachments'), file('b.pdf', Buffer.alloc(3_000_000)))).status, 413);
  assert.equal((await post(at(draft.id, '/attachments/createUploadSession'), session('c.zip', 2_999_999))).status, 400);
  const bytes = Buffer.from(Uint8Array.from({ length: 7_000_000 }, (_, index) => index % 251));
  const opened = (await post(at(draft.id, '/attachments/createUploadSession'), session('c.zip', bytes.length))).json;
  assert.ok(isGraphUploadAddress(opened.uploadUrl));
  const piece = (from: number, to: number, headers: Record<string, string> = {}) => ask('PUT', opened.uploadUrl, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${from}-${to - 1}/${bytes.length}`, ...headers }, bytes.subarray(from, to));
  assert.equal((await piece(0, 3_276_800, all)).status, 401, 'the token of Graph is refused');
  assert.deepEqual((await piece(0, 3_276_800)).json.nextExpectedRanges, ['3276800-']);
  assert.equal((await piece(0, 3_276_800)).status, 416);
  assert.equal((await piece(3_276_800, 6_553_600)).status, 200);
  const last = await piece(6_553_600, bytes.length);
  assert.deepEqual([last.status, /\/Attachments\('/.test(last.headers['location'] ?? '')], [201, true]);
  const listed = (await ask('GET', at(draft.id, '/attachments?$select=id,name'), all)).json.value;
  assert.deepEqual(listed.map((a: any) => a.name), ['a.pdf', 'c.zip']);
  assert.ok(last.headers['location']!.includes(encodeURIComponent(listed[1].id)));
  const { attachments } = graph.messages.get(draft.id)!.content!;
  assert.deepEqual(attachments.map((a) => [a.way, sha256(a.bytes)]), [['inline', sha256(small)], ['session', sha256(bytes)]]);

  assert.equal((await ask('POST', at(draft.id, '/send'), scopes('Mail.ReadWrite'))).status, 403);
  graph.edit(draft.id, (content) => { content.subject = 'changed'; });
  assert.equal((await ask('GET', at(draft.id, '?$select=subject,body'), all)).json.subject, 'changed');
  graph.host.after = ({ url }) => (url.pathname.endsWith('/send') ? 'drop' : undefined);
  await assert.rejects(ask('POST', at(draft.id, '/send'), all), { code: 'network_error' });
  assert.deepEqual([graph.sent.length, graph.sent[0]!.isDraft, graph.sent[0]!.content!.attachments.length], [1, false, 2], 'sent, although no answer came');
  const other = await make();
  assert.equal((await ask('DELETE', at(other.id), scopes('Mail.Read'))).status, 403);
  assert.equal((await ask('DELETE', at(other.id), all)).status, 204);
  assert.equal(graph.messages.has(other.id), false);
});

test('FIXTURE-23 the list of writes knows the uploads, and nothing else that looks like them', () => {
  const upload = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send';
  const draft = 'https://graph.microsoft.com/v1.0/me/messages/a%2Fb';
  assert.equal(matchVendorWrite('gmail', 'POST', `${upload}?uploadType=multipart`, 'gated_send')?.kind, 'gmail.upload_send');
  assert.deepEqual(matchVendorWrite('outlook', 'DELETE', draft, 'drafts_only'), { kind: 'graph.delete_draft', id: 'a/b' });
  assert.equal(matchVendorWrite('outlook', 'POST', `${draft}/attachments/createUploadSession`, 'drafts_only')?.kind, 'graph.upload_session');
  assert.equal(matchVendorRequest('outlook', 'GET', `${draft}/attachments?$select=id,name`)?.kind, 'graph.attachments');
  for (const [provider, method, url, policy] of [
    ['gmail', 'POST', upload, 'gated_send'], ['gmail', 'POST', `${upload}?uploadType=resumable`, 'gated_send'], ['gmail', 'POST', `${upload}?uploadType=multipart&x=1`, 'gated_send'], ['gmail', 'POST', `${upload}?uploadType=multipart`, 'triage_actions'],
    ['outlook', 'POST', `${draft}/send`, 'triage_actions'], ['outlook', 'DELETE', draft, 'read_only'], ['outlook', 'PUT', draft, 'gated_send'], ['outlook', 'DELETE', `${draft}/attachments/x`, 'gated_send'],
  ] as const) assert.equal(matchVendorWrite(provider, method, url, policy), null, `${method} ${url} ${policy}`);
  for (const [url, allowed] of [
    ['https://outlook.office.com/api/v2.0/x?authtoken=1', true], ['https://outlook.office365.com/api/v2.0/x', true], ['http://outlook.office.com/api/x', false], ['https://outlook.office.com.evil.test/api/x', false],
    ['https://outlook.office.com:444/api/x', false], ['https://a@outlook.office.com/api/x', false], ['https://outlook.office.com/owa/x', false], ['nonsense', false],
  ] as const) assert.equal(isGraphUploadAddress(url), allowed, url);
});

test('FIXTURE-24 the Phase 3 home upgrades, and what waits in it is sent with the bytes of Phase 3', async (t) => {
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  const smtp = await FakeSmtpServer.start({ security: 'tls', ...cert, user: server.user, password: server.password });
  t.after(async () => { await server.stop(); await smtp.stop(); });
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const home = join(tempDir(t), 'home');
  const { connect, tables } = createPhase3Home({ home, server, smtp, trustedCertPem: cert.cert, now: clock.now(), credentials });
  const old = connect();
  assert.equal(old.prepare('PRAGMA user_version').get()?.['user_version'], 3);
  assert.deepEqual([old.prepare('PRAGMA foreign_key_check').all(), verifyChain(old).brokenAt], [[], null]);
  old.close();
  assert.ok(tables['approval_requests']!.every((row) => payloadHash(row as any) === row['payload_sha256']));

  const notifier = new RecordingNotifier();
  const net = new VendorNet(t, clock);
  const services = createServices({ home, clock, credentials, http: net.transport, kenotexDir: join(home, '..', 'Kenotex') });
  t.after(() => services.close());
  const result = await services.approvals.approve(PHASE3.request, async (preview) => preview.payloadSha256.slice(0, 6));
  assert.deepEqual([result.state, smtp.deliveries.map(({ data }) => sha256(data))], ['done', [PHASE3.requestMimeSha256]]);
  const engine = await createEngine({ home, clock, credentials, notifier, http: net.transport, random: () => 0.5, kenotexDir: join(home, '..', 'Kenotex') });
  t.after(() => engine.stop());
  await engine.runOnce({ force: true });
  assert.deepEqual(server.mailbox('Drafts').messages.map(({ source }) => sha256(source)), [PHASE3.savedMimeSha256]);
});
