import assert from 'node:assert/strict';
import test from 'node:test';
import { ImapFlow } from 'imapflow';
import { selfSignedCert } from './certs.ts';
import { FakeImapServer } from './fake-imap.ts';
import { mail } from './mail.ts';
import { NOT_MACOS, recordingWrapper, tempKeychain } from './system.ts';

test('FIXTURE-01 the fake IMAP server works with a real client over TLS and STARTTLS', async (t) => {
  const pair = selfSignedCert();
  for (const security of ['tls', 'starttls'] as const) {
    const server = await FakeImapServer.start({ security, ...pair });
    t.after(() => server.stop());
    const source = mail({ subject: 'hello' });
    server.inbox.append(source, { internalDate: new Date(Date.UTC(2026, 5, 1)) });
    server.inbox.append(mail(), { seen: true });
    const client = new ImapFlow({
      host: server.host, port: server.port, secure: security === 'tls', logger: false,
      ...(security === 'starttls' ? { doSTARTTLS: true } : {}),
      auth: { user: server.user, pass: server.password },
      tls: { ca: [pair.cert], checkServerIdentity: () => undefined }, disableAutoIdle: true, disableCompression: true,
    });
    client.on('error', () => {});
    await client.connect();
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    assert.equal(box.exists, 2);
    assert.equal(String(box.uidValidity), '1000');
    assert.equal(box.uidNext, 3);
    assert.deepEqual(await client.search({ uid: '1:*', since: new Date(Date.UTC(2026, 5, 1)) }, { uid: true, strict: true }), [1, 2]);
    const rows = [];
    for await (const row of client.fetch('1:2', { uid: true, flags: true, internalDate: true, size: true, source: { start: 0, maxLength: 50 } }, { uid: true })) rows.push(row);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.source?.toString(), source.slice(0, 50));
    assert.equal(rows[0]?.size, source.length);
    assert.equal(rows[1]?.flags?.has('\\Seen'), true);
    assert.equal(server.inbox.messages[0]?.flags.size, 0);
    await client.logout();
    assert.equal(server.count('EXAMINE'), 1);
    assert.equal(server.count('SELECT'), 0);
  }
});

test('FIXTURE-02 the throwaway keychain and the recording wrapper work', { skip: NOT_MACOS }, (t) => {
  const keychain = tempKeychain(t);
  assert.match(keychain, /test\.keychain-db$/);
  assert.deepEqual(recordingWrapper(t, '/usr/bin/true').calls(), []);
});
