import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import test, { type TestContext } from 'node:test';
import tls from 'node:tls';
import { requestSending } from '../../src/app/requests.ts';
import type { SmtpSettings } from '../../src/app/write-services.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { SmtpConfig } from '../../src/domain/types.ts';
import { openSmtp, sendMail } from '../../src/providers/smtp/client.ts';
import { getDraft, insertDraft } from '../../src/storage/drafts.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeSmtpServer, type FakeSmtpOptions, type SmtpFault } from '../support/fake-smtp.ts';
import { imapHome } from './support.ts';

const cert = selfSignedCert();
const MIME = Buffer.from('Subject: x\r\n\r\n.dot\r\n..two\r\nend\r\n');

async function server(t: TestContext, options: Partial<FakeSmtpOptions> = {}) {
  const smtp = await FakeSmtpServer.start({ security: 'tls', ...cert, ...options });
  t.after(() => smtp.stop());
  const config: SmtpConfig = { host: smtp.host, port: smtp.port, tlsMode: options.security ?? 'tls', username: smtp.user, trustedCertPem: cert.cert, sentCopy: 'append' };
  const send = async (recipients = ['b@x.test'], dispatch: () => Promise<void> = async () => {}): Promise<string[] | string> => {
    const timings = { socketIdleTimeoutMs: 300 };
    try {
      const session = await openSmtp(config, new Secret(smtp.password), new AbortController().signal, timings);
      try { return await sendMail(session, { mime: MIME, from: 'a@x.test', recipients }, dispatch, timings); } finally { session.connection.quit(); }
    } catch (error) { return (error as MailtrixError).code ?? String(error); }
  };
  return { smtp, config, send };
}

test('sends the exact bytes and envelope over TLS and STARTTLS and does not name the computer', async (t) => {
  for (const security of ['tls', 'starttls'] as const) {
    const { smtp, send } = await server(t, { security });
    assert.deepEqual(await send(['b@x.test', 'c@x.test']), []);
    assert.deepEqual([smtp.deliveries.length, smtp.deliveries[0]!.from, smtp.deliveries[0]!.recipients], [1, 'a@x.test', ['b@x.test', 'c@x.test']]);
    assert.ok(smtp.deliveries[0]!.data.equals(MIME));
    assert.ok(smtp.commands.every(({ line, tls, name }) => !line.includes(hostname()) && (tls || name === 'EHLO' || name === 'STARTTLS')));
  }
  const plain = await server(t, { security: 'starttls', hideStarttls: true });
  assert.deepEqual([await plain.send(), plain.smtp.count('AUTH')], ['starttls_unavailable', 0]);
  const other = await server(t);
  other.config.trustedCertPem = selfSignedCert().cert;
  assert.deepEqual([await other.send(), other.smtp.commands.length], ['tls_untrusted_certificate', 0]);
});

test('complete answers and everything before the text are certain, the rest is not', async (t) => {
  const cases: [string, SmtpFault, string][] = [
    ['AUTH', { kind: 'raw', bytes: '454 later\r\n' }, 'auth_temporarily_refused'],
    ['MAIL', { kind: 'raw', bytes: '550 no\r\n' }, 'send_rejected'],
    ['MAIL', { kind: 'drop' }, 'network_error'],
    ['RCPT', { kind: 'raw', bytes: '450-a\r\n450 b\r\n' }, 'rate_limited'],
    ['RCPT', { kind: 'hang' }, 'timeout'],
    ['DATA', { kind: 'raw', bytes: '55', close: true }, 'network_error'],
    ['DATA', { kind: 'raw', bytes: '354 go\r\n250 taken\r\n' }, 'protocol_error'],
    ['DATA', { kind: 'cut-text', after: 5 }, 'outcome_unknown'],
    ['MESSAGE', { kind: 'raw', bytes: '554 no\r\n' }, 'send_rejected'],
    ['MESSAGE', { kind: 'raw', bytes: '452 full\r\n', close: true }, 'rate_limited'],
    ['MESSAGE', { kind: 'raw', bytes: '554 no', close: true }, 'outcome_unknown'],
    ['MESSAGE', { kind: 'raw', bytes: '554-no\r\n', close: true }, 'outcome_unknown'],
    ['MESSAGE', { kind: 'raw', bytes: '354 more\r\n' }, 'outcome_unknown'],
    ['MESSAGE', { kind: 'drop' }, 'outcome_unknown'],
    ['MESSAGE', { kind: 'accepted', then: 'close' }, 'outcome_unknown'],
    ['MESSAGE', { kind: 'accepted', then: 'hang' }, 'outcome_unknown'],
  ];
  const { smtp, send } = await server(t);
  for (const [name, fault, expected] of cases) {
    smtp.fault = (command) => (command.name === name ? fault : undefined);
    assert.equal(await send(), expected, `${name} ${JSON.stringify(fault)}`);
  }
  smtp.fault = ({ name }) => (name === 'MESSAGE' ? { kind: 'accepted', bytes: '250 ok\r\n', then: 'close' } : undefined);
  assert.deepEqual(await send(), []);
});

test('some refused recipients are named, all of them end the mail, and dispatch comes right before MAIL', async (t) => {
  const { smtp, send } = await server(t);
  smtp.refused.add('b@x.test');
  assert.deepEqual(await send(['b@x.test', 'c@x.test']), ['b@x.test']);
  assert.deepEqual(smtp.deliveries[0]!.recipients, ['c@x.test']);
  assert.equal(await send(['b@x.test']), 'send_rejected');
  smtp.commands.length = 0;
  assert.match(String(await send(['c@x.test'], async () => { throw new Error('stop'); })), /stop/);
  assert.equal(await send(['c@x.test>\r\nRCPT TO:<d@x.test']), 'invalid_input');
  assert.deepEqual(smtp.commands.map(({ name }) => name).filter((name) => !['EHLO', 'AUTH', 'QUIT'].includes(name)), []);
});

test('set-smtp logs in before it stores, sends nothing, and an approved mail then goes out once with its copy in Sent', async (t) => {
  const { smtp } = await server(t, { user: 'user@corp.test' });
  const f = await imapHome(t);
  smtp.user = f.server.user;
  smtp.password = f.server.password;
  const { accounts } = f.services;
  const settings: SmtpSettings = { host: smtp.host, port: smtp.port, trustedCertPem: cert.cert };
  smtp.password = 'other';
  await assert.rejects(accounts.setSmtp('a', settings), { code: 'auth_failed' });
  await assert.rejects(accounts.setSmtp('a', { port: 25 }), { code: 'invalid_input' });
  assert.equal(accounts.writeSettings('a').smtp, null);
  smtp.password = f.server.password;
  await accounts.setSmtp('a', settings);
  assert.deepEqual(accounts.writeSettings('a').smtp, { host: smtp.host, port: smtp.port, tlsMode: 'tls', username: f.server.user, trustedCertPem: `${cert.cert.trim()}\n`, sentCopy: 'append' });
  assert.equal(smtp.count('MAIL'), 0);

  f.receive({ subject: 'Hi', from: 'Ann <ann@shop.test>' });
  await (await f.engine()).runOnce();
  f.server.mailbox('Sent');
  f.db.exec(`UPDATE accounts SET write_policy = 'gated_send', folders_json = '{"sent":{"path":"Sent","origin":"user"}}'`);
  const now = f.clock.now().getTime();
  const send = async () => {
    const id = randomUUID();
    insertDraft(f.db, { id, accountId: 'a', kind: 'reply', messageId: 1, state: 'ready', saveTo: 'local', to: ['ann@shop.test'], cc: [], subject: 'Re: Hi', text: 'Hello', includeQuote: true, intent: null, engine: 'given', createdBy: 'cli', rule: null, bodyFormat: 'plain', attachOriginal: 'none', attachmentsState: 'none' }, now);
    const filed = immediate(f.db, () => requestSending({ db: f.db, now, actor: 'cli' }, getDraft(f.db, id)!));
    if ('refused' in filed) throw filed.refused;
    return f.services.approvals.approve(filed.request.id, async ({ payloadSha256 }) => payloadSha256.slice(0, 6));
  };
  assert.deepEqual(await send(), { state: 'done', outcome: 'done', refusedRecipients: [], sentCopy: 'stored' });
  const [copy] = f.server.mailbox('Sent').messages;
  assert.deepEqual([smtp.deliveries.length, smtp.deliveries[0]!.data.equals(copy!.source), [...copy!.flags]], [1, true, ['\\Seen']]);
  f.server.fault = ({ name }) => (name === 'APPEND' ? { kind: 'reply', tagged: 'NO full' } : undefined);
  assert.deepEqual(await send(), { state: 'done', outcome: 'done', refusedRecipients: [], sentCopy: 'failed' });
  assert.equal(smtp.deliveries.length, 2);
});

test('the copy in Sent is what the approved request says, whatever the setting is by then', async (t) => {
  const { smtp } = await server(t);
  const f = await imapHome(t);
  Object.assign(smtp, { user: f.server.user, password: f.server.password });
  f.server.mailbox('Sent');
  f.receive({ subject: 'Hi', from: 'Ann <ann@shop.test>' });
  await (await f.engine()).runOnce();
  const set = (sentCopy: 'append' | 'server') => f.services.accounts.setSmtp('a', { host: smtp.host, port: smtp.port, trustedCertPem: cert.cert, sentCopy });
  const known = (folders: string) => { f.db.prepare("UPDATE accounts SET write_policy = 'gated_send', folders_json = ?").run(folders); };
  const cases = [
    ['append', '{"sent":{"path":"Sent","origin":"user"}}', /goes to the folder/, 'stored', 1],
    ['append', '{}', /none, because no Sent folder/, 'failed', 0],
    ['server', '{"sent":{"path":"Sent","origin":"user"}}', /left to the mail server/, 'provider', 0],
  ] as const;
  for (const [mode, folders, promised, sentCopy, copies] of cases) {
    await set(mode);
    known(folders);
    f.server.mailbox('Sent').messages.length = 0;
    const draft = await f.services.drafts.create({ accountId: 'a', kind: 'reply', messageId: '1', body: 'Hello' });
    const { approvalId } = f.services.drafts.send(draft.id);
    await set(mode === 'append' ? 'server' : 'append');
    const result = await f.services.approvals.approve(approvalId, async ({ text, payloadSha256 }) => { assert.match(text, promised); return payloadSha256.slice(0, 6); });
    assert.deepEqual([result.outcome, result.sentCopy, f.server.mailbox('Sent').messages.length], ['done', sentCopy, copies]);
  }
});

test('a server that refuses in its greeting is believed before anything is sent to it', async (t) => {
  for (const [greeting, expected] of [['421 busy\r\n', 'rate_limited'], ['554-no\r\n554 service\r\n', 'send_rejected'], ['354 what\r\n', 'protocol_error']] as const) {
    let received = '';
    const closed = Promise.withResolvers<void>();
    const refusing = tls.createServer(cert, (socket) => { socket.on('data', (chunk) => { received += chunk.toString(); }); socket.on('error', () => {}); socket.on('close', () => closed.resolve()); socket.write(greeting); });
    await new Promise<void>((resolve) => { refusing.listen(0, '127.0.0.1', resolve); });
    t.after(() => refusing.close());
    const config: SmtpConfig = { host: '127.0.0.1', port: (refusing.address() as AddressInfo).port, tlsMode: 'tls', username: 'u', trustedCertPem: cert.cert, sentCopy: 'append' };
    await assert.rejects(openSmtp(config, new Secret('p'), new AbortController().signal, { socketIdleTimeoutMs: 300 }), { code: expected });
    await closed.promise;
    assert.equal(received, '', greeting);
  }
});
