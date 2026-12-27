import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createEngine, type EngineDeps } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { Secret } from '../../src/domain/secret.ts';
import { IS_VISIBLE } from '../../src/storage/visibility.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { FakeImapServer, type FakeImapOptions } from '../support/fake-imap.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { FakeClock, FakeZone, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { mail, type MailOptions } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';

/** A home with the services and engines of the product, on fake vendors and a test clock. */
export function testHome(t: TestContext) {
  const clock = new FakeClock();
  const zone = new FakeZone('UTC');
  const net = new VendorNet(t, clock);
  const credentials = new MemoryCredentialStore();
  const notifier = new RecordingNotifier();
  const home = join(tempDir(t), 'home');
  const services = createServices({ home, clock, credentials, http: net.transport, zone: zone.read });
  const db = new DatabaseSync(join(home, 'mailtrix.db'));
  t.after(() => { services.close(); db.close(); });
  const engine = async (more: Partial<EngineDeps> = {}) => {
    const created = await createEngine({ home, clock, credentials, notifier, http: net.transport, zone: zone.read, random: () => 0.5, ...more });
    t.after(() => created.stop());
    return created;
  };
  const rows = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row).join(' '));
  return {
    home, clock, zone, net, credentials, notifier, services, db, engine, rows,
    visible: () => rows(`SELECT subject FROM messages m WHERE ${IS_VISIBLE} ORDER BY m.received_at, m.id`),
    status: (id = 'a') => rows(`SELECT state, coalesce(error_code, '-') FROM account_status WHERE account_id = '${id}'`)[0],
  };
}

const cert = selfSignedCert();

/** An IMAP account `a` of me@corp.test. `receive` puts a mail on the server. */
export async function imapHome(t: TestContext, options: Partial<FakeImapOptions> = {}, mailboxes = ['INBOX']) {
  const f = testHome(t);
  const server = await FakeImapServer.start({ security: 'tls', ...cert, ...options });
  t.after(() => server.stop());
  await f.services.accounts.add({
    id: 'a', address: 'me@corp.test', host: server.host, port: server.port, tlsMode: 'tls', username: server.user, trustedCertPem: cert.cert, mailboxes,
  }, new Secret(server.password));
  return { ...f, server, cert, receive: (message: MailOptions, mailbox = 'INBOX') => server.mailbox(mailbox).append(mail(message), { internalDate: f.clock.now() }) };
}

export async function gmailHome(t: TestContext, mailboxes = ['INBOX']) {
  const f = testHome(t);
  const oauth = await FakeOAuth.start(f.net, 'gmail', f.clock);
  const gmail = await FakeGmail.start(f.net, oauth, f.clock);
  await f.services.accounts.addOAuth({ id: 'a', provider: 'gmail', address: gmail.address, clientId: 'client-fixture', mailboxes }, {
    method: 'loopback', clientSecret: async () => new Secret(oauth.clientSecret!), prompt: (prompt) => { if (prompt.kind === 'url') void oauth.browse(prompt.url); },
  });
  return { ...f, oauth, gmail };
}

export async function graphHome(t: TestContext, mailboxes = ['INBOX']) {
  const f = testHome(t);
  const oauth = await FakeOAuth.start(f.net, 'outlook', f.clock);
  const graph = await FakeGraph.start(f.net, oauth, f.clock);
  await f.services.accounts.addOAuth({ id: 'a', provider: 'outlook', address: graph.address, clientId: 'client-fixture', mailboxes }, {
    method: 'loopback', prompt: (prompt) => { if (prompt.kind === 'url') void oauth.browse(prompt.url, { mailbox: graph.address }); },
  });
  return { ...f, oauth, graph };
}
