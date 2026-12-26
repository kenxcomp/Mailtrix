import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createQueries } from '../../src/app/queries.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { mail } from '../support/mail.ts';
import { gmailHome, graphHome, testHome } from './support.ts';

test('an IMAP, a Gmail and an Outlook account in one engine show the same mail the same way', async (t) => {
  const f = testHome(t);
  const { services, clock, net } = f;
  const pair = selfSignedCert();
  const imap = await FakeImapServer.start({ security: 'tls', ...pair });
  t.after(() => imap.stop());
  const [google, microsoft] = [await FakeOAuth.start(net, 'gmail', clock), await FakeOAuth.start(net, 'outlook', clock)];
  const [gmail, graph, channels] = [await FakeGmail.start(net, google, clock), await FakeGraph.start(net, microsoft, clock), await FakeChannels.start(net)];
  await services.accounts.add({ id: 'imap', address: imap.user, username: imap.user, host: imap.host, port: imap.port, tlsMode: 'tls', trustedCertPem: pair.cert }, new Secret(imap.password));
  await services.accounts.addOAuth({ id: 'gmail', provider: 'gmail', address: gmail.address, clientId: 'c' }, {
    method: 'loopback', clientSecret: async () => new Secret(google.clientSecret!), prompt: (p) => { if (p.kind === 'url') void google.browse(p.url); },
  });
  await services.accounts.addOAuth({ id: 'outlook', provider: 'outlook', address: graph.address, clientId: 'c' }, {
    method: 'loopback', prompt: (p) => { if (p.kind === 'url') void microsoft.browse(p.url, { mailbox: graph.address }); },
  });
  await services.channels.add({ id: 'hook', kind: 'webhook', content: 'metadata', accountIds: null }, { url: WEBHOOK_URL, secret: 'canary-signing-secret' });
  services.sections.add({ id: 'news', title: 'News' });
  services.rules.add({ name: 'weekly', match: { list_key: 'weekly.example.test' }, action: { digest_section: 'news' } });
  for (const id of ['imap', 'gmail', 'outlook']) await services.accounts.test(id);

  const engine = await f.engine();
  const deliver = (source: string) => {
    imap.inbox.append(source, { internalDate: clock.now() });
    gmail.deliver(source, { receivedAt: clock.now() });
    graph.deliver(source, { receivedAt: clock.now() });
  };
  const sync = async () => {
    const { accounts } = await engine.runOnce({ force: true });
    assert.deepEqual(accounts.map((a) => [a.accountId, a.ok]).sort(), [['gmail', true], ['imap', true], ['outlook', true]]);
  };
  await sync();
  await clock.advance(60_000);
  deliver(mail({ subject: 'hello', to: [imap.user, gmail.address, graph.address].join(', '), text: 'Shall we meet?', headers: ['X-Priority: 1'], attachments: [{ name: 'plan.pdf' }] }));
  deliver(mail({ subject: 'issue 1', headers: ['List-Id: <weekly.example.test>', 'List-Unsubscribe: <mailto:x@example.test>'] }));
  await sync();

  assert.deepEqual(f.notifier.delivered.map((n) => n.body.includes('hello')), [true, true, true]);
  assert.deepEqual(channels.webhook.requests.map((r) => JSON.parse(r.body)).map((b) => `${b.account_id} ${b.body}`).sort(), ['gmail hello', 'imap hello', 'outlook hello']);
  const db = openDatabase(f.home, 'readonly');
  t.after(() => db.close());
  const queries = createQueries(db, { clock });
  const unread = (account: string) => queries.list_unread({ account_id: account }).messages.map((m) => ({ ...m, id: 0, thread_id: 0, account_id: 0 }));
  assert.equal(unread('imap').length, 2);
  for (const account of ['gmail', 'outlook']) assert.deepEqual(unread(account), unread('imap'), account);
  const { sections, unsorted } = queries.list_digest_sections({});
  assert.deepEqual([sections[0]!.subscription_count, sections[0]!.unread_count, unsorted.subscription_count], [3, 3, 0]);
  assert.equal(queries.get_digest({ section: 'news' }).subscriptions.length, 3);
  assert.deepEqual(net.escaped, []);

  const stored = readdirSync(f.home).map((name) => readFileSync(join(f.home, name), 'latin1')).join('');
  for (const secret of [google.clientSecret!, 'canary-signing-secret', WEBHOOK_URL, imap.password]) assert.ok(!stored.includes(secret));
});

test('the test of an account without mailboxes still needs a working login', async (t) => {
  for (const [f, address] of [[await gmailHome(t), 'user@gmail.test'], [await graphHome(t), 'user@outlook.test']] as const) {
    f.services.accounts.removeMailbox('a', 'INBOX');
    await f.services.accounts.test('a');
    f.oauth.revoke(address);
    await f.clock.jump(60 * 60_000);
    await assert.rejects(f.services.accounts.test('a'), { code: 'auth_failed' });
    f.credentials.items.clear();
    await assert.rejects(f.services.accounts.test('a'), { code: 'credential_missing' });
  }
});
