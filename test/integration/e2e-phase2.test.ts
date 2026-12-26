import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { Secret } from '../../src/domain/secret.ts';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';
import { bounded, cycle, mailboxServer } from './harness.ts';
import { mcp } from './mcp-client.ts';
import { vendorRig } from './vendor-harness.ts';

test('E2E-02 IMAP, Gmail and Graph produce native and webhook notifications and sectioned digest entries', bounded, async (t) => {
  const r = vendorRig(t);
  const gmail = await r.gmail();
  const graph = await r.graph();
  const fake = await FakeChannels.start(r.net);
  const { cert, server } = await mailboxServer(t);
  await r.services.accounts.add({ id: 'imap', address: 'user@example.test', host: server.host, port: server.port, tlsMode: 'tls',
    username: server.user, trustedCertPem: cert.cert }, new Secret(server.password));
  await r.add(gmail.oauth, gmail.api.address);
  await r.add(graph.oauth, graph.api.address);
  await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  r.services.sections.add({ id: 'reading', title: 'Reading' });
  r.services.rules.add({ name: 'important digest', match: { list_key: 'news.example.test' },
    action: { severity: 'important', digest_section: 'reading' } });
  const engine = await r.engine();
  await cycle(engine, 'imap');
  await r.clock.advance(1000);
  const issue = (provider: string) => mail({ subject: `issue from ${provider}`, headers: ['List-Id: News <news.example.test>'] });
  server.inbox.append(issue('imap'), { internalDate: r.clock.now() });
  gmail.api.deliver(issue('gmail'));
  graph.api.deliver(issue('outlook'));
  await cycle(engine, 'imap');
  await cycle(engine, 'gmail');
  await cycle(engine, 'outlook');
  const accounts = ['gmail', 'imap', 'outlook'];
  assert.deepEqual(r.notifier.delivered.map(({ accountId }) => accountId).sort(), accounts);
  assert.deepEqual(fake.webhook.requests.map(({ body }) => JSON.parse(body).account_id).sort(), accounts);
  const root = tempDir(t);
  const client = await mcp(t, { MAILTRIX_HOME: r.home, MAILTRIX_KEYCHAIN: join(root, 'absent-keychain'),
    MAILTRIX_NOTIFIER: 'none', MAILTRIX_LAUNCH_AGENTS_DIR: join(root, 'agents') });
  const date = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(r.clock.now());
  const digest = await client.call('get_digest', { date, section: 'reading' });
  assert.deepEqual(digest.subscriptions.map(({ account_id }) => account_id).sort(), accounts);
  assert.ok(digest.subscriptions.every(({ messages, section }) => messages.length === 1 && section?.id === 'reading'));
  const search = await client.call('search_emails', { query: 'issue from' });
  assert.deepEqual(search.messages.map(({ account_id }) => account_id).sort(), accounts);
});
