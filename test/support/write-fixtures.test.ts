import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { createEngine } from '../../src/app/engine.ts';
import { matchVendorWrite } from '../../src/domain/contracts/vendor-requests.ts';
import type { HttpRequest } from '../../src/domain/ports.ts';
import { selfSignedCert } from './certs.ts';
import { FakeGmail } from './fake-gmail.ts';
import { FakeGraph } from './fake-graph.ts';
import { FakeImapServer } from './fake-imap.ts';
import { FakeKenotex, KenotexProcess } from './fake-kenotex.ts';
import { FakeOAuth } from './fake-oauth.ts';
import { FakeSmtpServer, type SmtpFault } from './fake-smtp.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from './fakes.ts';
import { mail } from './mail.ts';
import { createPhase2Home } from './phase2-home.ts';
import { childEnv, cliEnv, NOT_MACOS, tempDir } from './system.ts';
import { openTerminal } from './terminal.ts';
import { VendorNet } from './vendor-net.ts';

const cert = selfSignedCert();
const signal = () => AbortSignal.timeout(5000);

test('FIXTURE-10 the fake SMTP server takes mail from a real client and injects faults at every step', async (t) => {
  for (const security of ['tls', 'starttls'] as const) {
    const server = await FakeSmtpServer.start({ security, ...cert });
    t.after(() => server.stop());
    const send = (options: object = {}) => {
      const transport = nodemailer.createTransport({
        host: server.host, port: server.port, secure: security === 'tls', requireTLS: true, auth: { user: server.user, pass: server.password }, tls: { ca: cert.cert, checkServerIdentity: () => undefined }, ...options,
      });
      return transport.sendMail({ envelope: { from: 'a@example.test', to: ['b@example.test', 'c@example.test'] }, raw: 'Subject: x\r\n\r\n.dot\r\nä\r\n' }).finally(() => transport.close());
    };
    await send();
    assert.deepEqual(server.deliveries.map(({ from, recipients, data }) => [from, recipients, data.toString()]), [['a@example.test', ['b@example.test', 'c@example.test'], 'Subject: x\r\n\r\n.dot\r\nä\r\n']]);
    assert.ok(server.commands.filter((c) => c.name === 'AUTH' || c.name === 'MAIL').every((c) => c.tls));
    await assert.rejects(send({ auth: { user: server.user, pass: 'wrong' } }), { responseCode: 535 });
    server.refused.add('b@example.test');
    assert.deepEqual((await send()).rejected, ['b@example.test']);
    const taken: [string, SmtpFault, number][] = [
      ['MAIL', { kind: 'drop' }, 0], ['DATA', { kind: 'raw', bytes: '451 later\r\n' }, 0], ['DATA', { kind: 'cut-text', after: 5 }, 0], ['MESSAGE', { kind: 'drop' }, 0],
      ['MESSAGE', { kind: 'raw', bytes: '554 no\r\n' }, 0], ['MESSAGE', { kind: 'accepted', bytes: '250 unfinis', then: 'close' }, 1], ['MESSAGE', { kind: 'accepted', then: 'close' }, 1],
    ];
    for (const [name, fault, effect] of taken) {
      const before = server.deliveries.length;
      server.fault = (command) => (command.name === name ? fault : undefined);
      await send().then(() => { assert.equal(effect, 1); }, () => {});
      assert.equal(server.deliveries.length - before, effect, JSON.stringify([name, fault]));
    }
  }
  const plain = await FakeSmtpServer.start({ security: 'starttls', hideStarttls: true, ...cert });
  t.after(() => plain.stop());
  await assert.rejects(nodemailer.createTransport({ host: plain.host, port: plain.port, requireTLS: true, auth: { user: plain.user, pass: plain.password } }).verify());
  assert.equal(plain.count('AUTH'), 0);
});

test('FIXTURE-11 the fake IMAP server moves, marks, stores and erases mail for a real client', async (t) => {
  const server = await FakeImapServer.start({ security: 'tls', ...cert, extensions: ['MOVE', 'UIDPLUS', 'SPECIAL-USE'] });
  t.after(() => server.stop());
  const archive = server.mailbox('Archive');
  archive.specialUse = '\\Archive';
  const uids = [1, 2, 3, 4].map(() => server.inbox.append(mail()).uid);
  const open = async () => {
    const client = new ImapFlow({ host: server.host, port: server.port, secure: true, auth: { user: server.user, pass: server.password }, logger: false, tls: { ca: cert.cert, checkServerIdentity: () => undefined } });
    client.on('error', () => {});
    t.after(() => client.close());
    await client.connect();
    return client;
  };
  let client = await open();
  assert.equal((await client.list()).find((f) => f.path === 'Archive')?.specialUse, '\\Archive');
  const box = await client.mailboxOpen('INBOX');
  assert.equal(box.permanentFlags?.has('\\*'), true);
  assert.equal(await client.messageFlagsAdd(String(uids[0]), ['Later'], { uid: true }), true);
  assert.ok(server.inbox.messages[0]!.flags.has('Later'));
  const moved = await client.messageMove(String(uids[0]), 'Archive', { uid: true });
  assert.deepEqual([moved && [...moved.uidMap!], archive.messages.length, server.inbox.messages.length], [[[uids[0], 1]], 1, 3]);
  assert.ok(archive.messages[0]!.flags.has('Later'));
  server.inbox.messages[0]!.flags.add('\\Deleted');
  await client.messageDelete(String(uids[2]), { uid: true });
  assert.deepEqual(server.inbox.messages.map((m) => m.uid), [uids[1], uids[3]], 'UID EXPUNGE keeps other mail that is marked');
  const source = Buffer.from('Subject: ä\r\n\r\n\u{1F600}\xff\r\n', 'utf8');
  await client.append('Archive', source, ['\\Seen']);
  assert.deepEqual([archive.messages[1]!.source.equals(source), [...archive.messages[1]!.flags]], [true, ['\\Seen']]);
  await assert.rejects(client.append('Missing', source));
  client.close();

  server.extensions.delete('MOVE');
  client = await open();
  await client.mailboxOpen('INBOX');
  server.fault = (command) => (command.name === 'UID COPY' ? { kind: 'broken', effect: true, untagged: ['NO not now'], then: 'close' } : undefined);
  await client.messageMove(String(uids[1]), 'Archive', { uid: true }).catch(() => {});
  assert.equal(archive.messages.length, 3, 'copied, although no answer came');
  server.fault = (command) => (command.name === 'UID STORE' ? { kind: 'reply', tagged: 'NO refused' } : undefined);
  client = await open();
  await client.mailboxOpen('INBOX');
  await client.messageFlagsAdd(String(uids[1]), ['X'], { uid: true }).catch(() => {});
  assert.equal(server.inbox.messages[0]!.flags.has('X'), false);
  server.fault = () => undefined;
  server.inbox.keywords = false;
  await client.mailboxClose();
  assert.equal((await client.mailboxOpen('INBOX')).permanentFlags?.has('\\*'), false);
  await client.mailboxClose();
  await client.mailboxOpen('INBOX', { readOnly: true });
  await client.messageDelete(String(uids[1]), { uid: true }).catch(() => {});
  assert.equal(server.inbox.messages.length, 1, 'CLOSE after SELECT erased the marked message, EXAMINE changes nothing');
});

async function api(t: TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const ask = (token: string) => async (method: HttpRequest['method'], url: string, body?: string | object, headers: Record<string, string> = {}) => {
    const answer = await net.transport({
      url, method, headers: { authorization: `Bearer ${token}`, 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      maxResponseBytes: 1e6, direct: false,
    } as HttpRequest, signal());
    return { status: answer.status, json: answer.body === '' ? null : JSON.parse(answer.body) as any };
  };
  return { clock, net, ask };
}

test('FIXTURE-12 the fake Gmail API changes mail for tokens with the scope, and loses answers after the effect', async (t) => {
  const { clock, net, ask } = await api(t);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const gmail = await FakeGmail.start(net, oauth, clock);
  const scoped = (name: string) => ask(oauth.issue(gmail.address, 'c', `https://www.googleapis.com/auth/${name}`).access_token);
  const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const message = gmail.deliver(mail());
  const raw = Buffer.from(mail({ subject: 'out' })).toString('base64url');
  assert.equal((await scoped('gmail.readonly')('POST', `${base}/messages/send`, { raw })).status, 403);
  assert.equal((await scoped('gmail.compose')('POST', `${base}/messages/${message.id}/modify`, { addLabelIds: ['SPAM'] })).status, 403);
  assert.equal((await scoped('gmail.compose')('POST', `${base}/drafts`, { message: { raw, threadId: message.threadId } })).json.message.threadId, message.threadId);
  const write = scoped('gmail.modify');
  const before = gmail.historyId;
  assert.equal((await write('POST', `${base}/messages/${message.id}/modify`, { addLabelIds: ['Label_x'] })).status, 400);
  assert.deepEqual((await write('POST', `${base}/messages/${message.id}/modify`, { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] })).json.labelIds, ['UNREAD', 'SPAM']);
  assert.notEqual(gmail.historyId, before);
  assert.equal((await write('POST', `${base}/messages/${message.id}/trash`)).status, 200);
  assert.equal((await write('POST', `${base}/messages/ffff/trash`)).status, 404);
  gmail.host.after = () => 'drop';
  await assert.rejects(write('POST', `${base}/messages/send`, { raw }), { code: 'network_error' });
  assert.deepEqual([gmail.sent.length, gmail.drafts.length, gmail.sent[0]!.raw.toString('base64url') === raw], [1, 1, true]);
});

test('FIXTURE-13 the fake Graph API changes mail for tokens with the scope and checks ETags', async (t) => {
  const { clock, net, ask } = await api(t);
  const oauth = await FakeOAuth.start(net, 'outlook', clock);
  const graph = await FakeGraph.start(net, oauth, clock);
  const scoped = (...names: string[]) => ask(oauth.issue(graph.address, 'c', names.map((name) => `https://graph.microsoft.com/${name}`).join(' ')).access_token);
  const base = 'https://graph.microsoft.com/v1.0/me';
  const message = graph.deliver(mail(), { categories: ['Red'] });
  const at = `${base}/messages/${encodeURIComponent(message.id)}`;
  const mime = Buffer.from(mail({ subject: 'out' })).toString('base64');
  const write = scoped('Mail.ReadWrite');
  assert.equal((await write('POST', `${base}/sendMail`, mime)).status, 403);
  assert.equal((await scoped('Mail.Read')('PATCH', at, { categories: [] })).status, 403);
  assert.equal((await scoped('Mail.ReadWrite', 'Mail.Send')('POST', `${base}/sendMail`, mime)).status, 202);
  assert.equal((await write('POST', `${base}/messages`, mime)).json.isDraft, true);
  const { '@odata.etag': etag, categories } = (await write('GET', `${at}?$select=categories`)).json;
  assert.deepEqual(categories, ['Red']);
  graph.update(message.id, { isRead: true });
  assert.equal((await write('PATCH', at, { categories: ['Red', 'Blue'] }, { 'if-match': etag })).status, 412);
  const now = (await write('GET', at)).json['@odata.etag'];
  assert.deepEqual((await write('PATCH', at, { categories: ['Red', 'Blue'] }, { 'if-match': now })).json.categories, ['Red', 'Blue']);
  graph.idsChangeOnMove = true;
  const moved = (await write('POST', `${at}/move`, { destinationId: 'archive' })).json;
  assert.deepEqual([graph.messages.has(message.id), moved.parentFolderId], [true, graph.wellKnown('archive').id]);
  assert.equal((await write('GET', at)).status, 404);
  graph.host.after = () => ({ status: 504 });
  assert.equal((await write('POST', `${base}/messages/${encodeURIComponent(moved.id)}/permanentDelete`)).status, 504);
  assert.equal(graph.messages.has(moved.id), false);
  assert.deepEqual([graph.sent.length, graph.drafts.length, graph.sent[0]!.raw.toString('base64') === mime], [1, 1, true]);
});

test('FIXTURE-14 the list of writes depends on the policy and holds the documented paths only', () => {
  const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const graph = 'https://graph.microsoft.com/v1.0/me';
  assert.deepEqual(matchVendorWrite('gmail', 'POST', `${gmail}/messages/18ab/modify`, 'triage_actions'), { kind: 'gmail.modify', id: '18ab' });
  assert.deepEqual(matchVendorWrite('outlook', 'PATCH', `${graph}/messages/a%2Fb`, 'gated_send'), { kind: 'graph.categories', id: 'a/b' });
  assert.equal(matchVendorWrite('gmail', 'POST', `${gmail}/drafts`, 'drafts_only')?.kind, 'gmail.draft');
  for (const [provider, method, url, policy] of [
    ['gmail', 'POST', `${gmail}/drafts`, 'read_only'], ['gmail', 'POST', `${gmail}/messages/send`, 'triage_actions'], ['gmail', 'POST', `${gmail}/messages/18ab/trash`, 'triage_actions'],
    ['gmail', 'POST', `${gmail}/messages/batchDelete`, 'gated_send'], ['gmail', 'POST', `${gmail}/drafts/send`, 'gated_send'], ['gmail', 'POST', `${gmail}/messages/send?x=1`, 'gated_send'], ['gmail', 'GET', `${gmail}/drafts`, 'gated_send'],
    ['outlook', 'POST', `${graph}/sendMail`, 'triage_actions'], ['outlook', 'POST', `${graph}/messages/a/reply`, 'gated_send'], ['outlook', 'POST', `${graph}/messages/a/permanentDelete`, 'triage_actions'],
    ['outlook', 'PATCH', `${graph}/messages/a`, 'drafts_only'], ['outlook', 'POST', 'https://graph.microsoft.com/v1.0/users/a/sendMail', 'gated_send'], ['outlook', 'POST', 'http://graph.microsoft.com/v1.0/me/sendMail', 'gated_send'],
  ] as const) assert.equal(matchVendorWrite(provider, method, url, policy), null, `${method} ${url} ${policy}`);
});

test('FIXTURE-15 the fake Kenotex answers like the app, in this process and in another one', async (t) => {
  const dir = join(tempDir(t), 'Kenotex');
  const fake = await FakeKenotex.start(dir);
  t.after(() => fake.stop());
  assert.deepEqual([statSync(join(dir, 'local-http-instance.json')).mode & 0o777, statSync(join(dir, 'local-http-token')).mode & 0o777], [0o600, 0o600]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'local-http-instance.json'), 'utf8')), fake.instance);
  const ask = async (port: number, path: string, token?: string, body?: object) => {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    return { status: answer.status, connection: answer.headers.get('connection'), json: await answer.json() as any };
  };
  const health = await ask(fake.port, '/health');
  assert.deepEqual([health.status, health.connection, health.json.identity], [200, 'close', 'production']);
  assert.equal((await ask(fake.port, '/v1/categories', 'wrong')).status, 401);
  const created = await ask(fake.port, '/v1/todos', fake.token, { title: 'x', categoryId: 'cat-default-work', description: 'd' });
  assert.equal((await ask(fake.port, '/v1/todos?filter=all&limit=5', fake.token)).json.data[0].id, created.json.data.id);
  assert.equal((await ask(fake.port, '/v1/events', fake.token, { title: 'x', startDate: '2026-06-16 10:00', endDate: '2026-06-16 09:00' })).status, 422);
  await ask(fake.port, '/v1/events', fake.token, { title: 'x', startDate: '2026-06-16 10:00', endDate: '2026-06-16 11:00' });
  fake.items[1]!.hidden = true;
  assert.deepEqual((await ask(fake.port, '/v1/events?from=2026-06-16&to=2026-06-16', fake.token)).json.data, []);
  fake.after = () => 'drop';
  await assert.rejects(ask(fake.port, '/v1/todos', fake.token, { title: 'y', categoryId: 'cat-default-work' }));
  assert.equal(fake.items.length, 3);

  const other = await KenotexProcess.start(t, join(tempDir(t), 'Kenotex'), { identity: 'other' });
  assert.notEqual(other.instance.pid, process.pid);
  assert.equal((await ask(other.instance.port, '/v1/categories', other.token)).json.ok, true);
  assert.equal(other.requests.length, 1);
  await other.kill();
  assert.throws(() => process.kill(other.instance.pid, 0));
});

test('FIXTURE-16 the Phase 2 home upgrades and syncs without a new download or notice', async (t) => {
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const { clock, net } = await api(t);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const gmail = await FakeGmail.start(net, oauth, clock);
  const credentials = new MemoryCredentialStore();
  const home = join(tempDir(t), 'home');
  const { connect, tables } = createPhase2Home({ home, server, trustedCertPem: cert.cert, now: clock.now(), credentials, gmail: { api: gmail, oauth } });
  assert.deepEqual([tables['accounts']?.length, tables['messages']?.length, tables['notifier_channels']?.length, tables['audit_log']?.length], [3, 8, 2, 7]);
  const old = connect();
  assert.equal(old.prepare('PRAGMA user_version').get()?.['user_version'], 2);
  assert.deepEqual(old.prepare('PRAGMA foreign_key_check').all(), []);
  old.close();
  const notifier = new RecordingNotifier();
  const engine = await createEngine({ home, clock, credentials, notifier, http: net.transport, random: () => 0.5 });
  t.after(() => engine.stop());
  const report = await engine.runOnce({ force: true });
  assert.deepEqual(report.accounts.filter((a) => a.ok).map((a) => a.accountId).sort(), ['gmail', 'primary']);
  assert.equal(gmail.host.count((r) => r.url.searchParams.get('format') === 'raw'), 0);
  const db = connect();
  t.after(() => db.close());
  assert.deepEqual([db.prepare('SELECT count(*) AS n FROM messages').get()?.['n'], db.prepare("SELECT count(*) AS n FROM accounts WHERE write_policy = 'read_only'").get()?.['n']], [8, 3]);
});

test('FIXTURE-17 a program runs on a terminal, or with some of its streams elsewhere', { skip: NOT_MACOS }, async (t) => {
  const dir = tempDir(t);
  const program = `
    const tty = [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY].map(Boolean).join();
    process.stdout.write('tty ' + tty + ' columns ' + process.stdout.columns + '\\nname? ');
    require('readline').createInterface({ input: process.stdin }).once('line', (line) => { console.log('hello ' + line); process.exit(7); }).once('close', () => { console.log('end'); process.exit(3); });`;
  const run = (options = {}) => openTerminal(t, [process.execPath, '-e', program], { PATH: process.env['PATH'] ?? '' }, options);
  const all = run({ columns: 61 });
  await all.waitFor(/tty true,true,true columns 61/);
  await all.waitFor(/name\? /);
  all.type('Zoë\r');
  await all.waitFor(/hello Zoë/);
  assert.equal(await all.exit, 7);
  const ended = run({ stderr: join(dir, 'err') });
  await ended.waitFor(/tty true,true,false[^]*name\? /);
  ended.type('\x04');
  assert.equal(await ended.exit, 3);
  assert.ok(existsSync(join(dir, 'err')));
  const piped = run({ stdin: '/dev/null' });
  await piped.waitFor(/tty false,true,true/);
  assert.equal(await piped.exit, 3);
  const stopped = run();
  await stopped.waitFor(/name\? /);
  stopped.type('\x03');
  assert.equal(await stopped.exit, null);
});

test('FIXTURE-18 child processes get a Kenotex folder of their own', { skip: NOT_MACOS }, (t) => {
  const env = cliEnv(t);
  assert.equal(childEnv(env)['MAILTRIX_KENOTEX_DIR'], env.MAILTRIX_KENOTEX_DIR);
  const { MAILTRIX_KENOTEX_DIR: _, ...older } = env;
  assert.ok(childEnv(older)['MAILTRIX_KENOTEX_DIR']?.startsWith(join(env.MAILTRIX_HOME, '..')));
});
