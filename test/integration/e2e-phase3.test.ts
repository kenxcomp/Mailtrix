import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { Secret } from '../../src/domain/secret.ts';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { CLI_RESULT_SCHEMAS } from '../../src/domain/contracts/write-schemas.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { FakeSmtpServer } from '../support/fake-smtp.ts';
import { FakeClock, RecordingNotifier } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { cliEnv, NOT_MACOS, runCli } from '../support/system.ts';
import { cliTerminal } from '../support/terminal.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { mailboxServer } from './harness.ts';
import { bounded, code, rows } from './write-harness.ts';
import { writeMcp } from './write-mcp-harness.ts';

test('E2E-03 four accounts receive agent replies only after human approval and verify the common audit chain', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const env = cliEnv(t);
  const home = env.MAILTRIX_HOME;
  const clock = new FakeClock(Date.now());
  const credentials = createKeychainStore({ keychainPath: env.MAILTRIX_KEYCHAIN });
  const notifier = new RecordingNotifier();
  const net = new VendorNet(t, clock);
  const deps = { home, clock, credentials, http: net.transport, kenotexDir: env.MAILTRIX_KENOTEX_DIR };
  const services = createServices(deps);
  t.after(() => services.close());
  const imapAccounts = [];
  for (const id of ['enterprise', 'icloud']) {
    const { server, cert } = await mailboxServer(t, { extensions: ['UIDPLUS', 'MOVE', 'SPECIAL-USE'] });
    server.mailbox('Sent').specialUse = '\\Sent';
    const smtp = await FakeSmtpServer.start({ security: 'tls', ...cert, user: server.user, password: server.password });
    t.after(() => smtp.stop());
    const pem = join(dirname(home), `${id}.pem`);
    writeFileSync(pem, cert.cert);
    const result = await runCli(env, ['account', 'add', '--id', id, '--address', `${id}@example.test`,
      ...(id === 'icloud' ? ['--preset', 'icloud'] : []), '--username', server.user, '--host', server.host,
      '--port', String(server.port), '--tls', 'tls', '--trust-cert', pem, '--password-stdin'], { stdin: server.password + '\n' });
    assert.equal(result.code, 0, result.stderr);
    imapAccounts.push({ id, server, smtp, cert });
  }
  const google = await FakeOAuth.start(net, 'gmail', clock);
  const microsoft = await FakeOAuth.start(net, 'outlook', clock);
  const gmail = await FakeGmail.start(net, google, clock);
  const graph = await FakeGraph.start(net, microsoft, clock);
  for (const [oauth, api] of [[google, gmail], [microsoft, graph]] as const) {
    await services.accounts.addOAuth({ id: oauth.provider, provider: oauth.provider, address: api.address, clientId: 'client-fixture' }, {
      method: 'loopback', signal: t.signal, clientSecret: async () => oauth.clientSecret === null ? null : new Secret(oauth.clientSecret),
      prompt: (event) => { if (event.kind === 'url') void oauth.browse(event.url).catch(() => {}); },
    });
  }
  const engine = await createEngine({ ...deps, notifier, random: () => 0.5 });
  t.after(() => engine.stop());
  const cycle = async () => {
    const report = await engine.runOnce({ force: true });
    assert.deepEqual(report.accounts.filter(({ ok }) => ok).map(({ accountId }) => accountId).sort(), ['enterprise', 'gmail', 'icloud', 'outlook']);
  };
  await cycle();
  for (const { id, server, smtp, cert } of imapAccounts) {
    await services.accounts.setSmtp(id, { ...(id === 'icloud' ? { preset: 'icloud' } : {}), host: smtp.host, port: smtp.port,
      tlsMode: 'tls', username: server.user, trustedCertPem: cert.cert });
    await services.accounts.setWritePolicy(id, 'gated_send', { confirm: async () => id });
  }
  for (const oauth of [google, microsoft]) {
    await services.accounts.setWritePolicy(oauth.provider, 'gated_send', { confirm: async () => oauth.provider, login: {
      method: 'loopback', signal: t.signal, clientSecret: async () => oauth.clientSecret === null ? null : new Secret(oauth.clientSecret),
      prompt: (event) => { if (event.kind === 'url') void oauth.browse(event.url).catch(() => {}); },
    } });
  }
  await clock.advance(1000);
  for (const { id, server } of imapAccounts) server.inbox.append(mail({ subject: 'Reply requested', messageId: '<shared-original@example.test>', to: `${id}@example.test`, date: clock.now() }), { internalDate: clock.now() });
  for (const api of [gmail, graph]) api.deliver(mail({ subject: 'Reply requested', messageId: '<shared-original@example.test>', to: api.address, date: clock.now() }));
  await cycle();
  const messages = rows(home, "SELECT id, account_id FROM messages WHERE subject='Reply requested' ORDER BY account_id");
  assert.equal(messages.length, 4);
  const agent = await writeMcp(t, home);
  const requests = [];
  for (const message of messages) {
    const draft = await agent.call('create_draft', { account_id: String(message.account_id), message_id: String(message.id), kind: 'reply',
      intent: 'Confirm receipt and thank Alice', include_quote: false });
    assert.equal(draft.state, 'generating');
    requests.push({ account: String(message.account_id), draft: draft.id });
  }
  await cycle();
  const approvals = [];
  for (const request of requests) {
    assert.equal((await agent.call('get_draft', { draft_id: request.draft })).state, 'ready');
    approvals.push({ ...request, ...(await agent.call('send_draft', { draft_id: request.draft })) });
  }
  await cycle();
  const notified = notifier.delivered.filter(({ body, kind }) => kind === 'system' && /requests? wait|approval list/.test(body));
  assert.deepEqual(notified.map(({ accountId }) => accountId).sort(), ['enterprise', 'gmail', 'icloud', 'outlook']);
  assert.ok(imapAccounts.every(({ smtp }) => smtp.deliveries.length === 0));
  assert.equal(gmail.sent.length + graph.sent.length, 0);
  for (const request of approvals) {
    const id = request.approval_id;
    if (request.account === 'enterprise' || request.account === 'icloud') {
      const terminal = cliTerminal(t, env, ['approval', 'approve', id]);
      const shown = services.approvals.show(id);
      await terminal.waitFor(new RegExp(shown.payloadSha256));
      terminal.type((await code(shown)) + '\r');
      assert.equal(await terminal.exit, 0, terminal.output());
    } else {
      assert.equal((await services.approvals.approve(id, code)).state, 'done');
    }
  }
  await cycle();
  const messagesSent = [...imapAccounts.map(({ smtp }) => smtp.deliveries.map(({ data }) => data)),
    gmail.sent.map(({ raw }) => raw), graph.sent.map(({ raw }) => raw)];
  for (const deliveries of messagesSent) {
    assert.equal(deliveries.length, 1);
    const parsed = await simpleParser(deliveries[0]!);
    assert.equal(parsed.subject, 'Re: Reply requested');
    assert.match(parsed.text ?? '', /Confirm receipt and thank Alice/);
  }
  // Date and Message-ID belong to each request; From belongs to its account.
  const canonicalMime = (raw: Buffer) => raw.toString('utf8').replace(
    /^(?:From|Date|Message-ID):[^\r\n]*(?:\r\n[ \t][^\r\n]*)*\r\n/gim, '',
  );
  const wire = messagesSent.map(([raw]) => canonicalMime(raw!));
  assert.ok(wire.every((message) => message === wire[0]), 'SMTP, Gmail and Graph deliver the same reply bytes');
  const audit = await runCli(env, ['audit', 'verify', '--json']);
  assert.equal(audit.code, 0, audit.stderr);
  const verified = CLI_RESULT_SCHEMAS['audit verify'].parse(JSON.parse(audit.stdout));
  assert.equal(verified.ok, true);
  assert.equal(verified.uncovered, 0);
  assert.deepEqual(net.escaped, []);
});
