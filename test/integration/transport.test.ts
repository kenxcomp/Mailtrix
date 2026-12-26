import assert from 'node:assert/strict';
import test from 'node:test';
import { createImapProvider } from '../../src/providers/imap/provider.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { ImapAccountConfig } from '../../src/domain/types.ts';
import { selfSignedCert } from '../support/certs.ts';
import { cliEnv, NOT_MACOS, runCli } from '../support/system.ts';
import { bounded, login, mailboxServer } from './harness.ts';

function account(server: Awaited<ReturnType<typeof mailboxServer>>['server'], tlsMode: 'tls' | 'starttls', trustedCertPem: string | null): ImapAccountConfig {
  return {
    id: 'transport', generation: 'test', credentialRef: 'transport', label: 'Transport', provider: 'imap',
    address: server.user, host: server.host, port: server.port, tlsMode, trustedCertPem,
    username: server.user, pollSeconds: 120, trustedAuthservIds: [], egressPolicy: 'local_only',
    llmProfileId: null, enabled: true,
  };
}

test('TLS-01 both secure modes authenticate only over TLS; missing upgrade fails closed', bounded, async (t) => {
  for (const mode of ['tls', 'starttls'] as const) {
    const { server, cert } = await mailboxServer(t, { security: mode });
    const provider = createImapProvider();
    const session = await provider.connect(account(server, mode, cert.cert), new Secret(server.password), AbortSignal.timeout(5000));
    t.after(() => session.destroy());
    assert.equal((await session.openMailbox('INBOX')).exists, 0);
    await session.close();
    const auth = server.commands.filter((c) => login.test(c.name));
    assert.ok(auth.length);
    assert.ok(auth.every((c) => c.tls));
  }
  const { server, cert } = await mailboxServer(t, { security: 'starttls', hideStarttls: true });
  await assert.rejects(createImapProvider().connect(account(server, 'starttls', cert.cert), new Secret(server.password), AbortSignal.timeout(5000)), { code: 'starttls_unavailable' });
  // The greeting already lists the capabilities, so the client may stop without sending any command.
  assert.ok(server.connections > 0);
  assert.ok(!server.commands.some((c) => login.test(c.name)));
});

test('TLS-01 iCloud preset supplies the secure host, port and password hint', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const env = cliEnv(t);
  const added = await runCli(env, ['account', 'add', '--id', 'icloud', '--address', 'user@icloud.test', '--preset', 'icloud', '--password-stdin'], { stdin: 'fixture\n' });
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout + added.stderr, /app.specific password/i);
  const { openDatabase } = await import('../../src/storage/database.ts');
  const db = openDatabase(env.MAILTRIX_HOME, 'readonly');
  t.after(() => db.close());
  assert.deepEqual({ ...db.prepare('SELECT host, port, tls_mode FROM accounts').get() }, { host: 'imap.mail.me.com', port: 993, tls_mode: 'tls' });
});

test('TLS-02 self-signed leaves require their exact configured certificate', bounded, async (t) => {
  const { server, cert } = await mailboxServer(t);
  const provider = createImapProvider();
  const attempt = (pin: string | null) =>
    provider.connect(account(server, 'tls', pin), new Secret(server.password), AbortSignal.timeout(5000));
  for (const pin of [null, selfSignedCert().cert]) {
    await assert.rejects(attempt(pin), { code: 'tls_untrusted_certificate' });
    assert.equal(server.commands.filter((c) => login.test(c.name)).length, 0);
  }
  const session = await attempt(cert.cert);
  t.after(() => session.destroy());
  assert.equal((await session.openMailbox('INBOX')).exists, 0);
  await session.close();
  assert.ok(server.commands.some((c) => login.test(c.name) && c.tls));
});
