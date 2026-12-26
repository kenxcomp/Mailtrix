import assert from 'node:assert/strict';
import test from 'node:test';
import { matchVendorRequest } from '../../src/domain/contracts/vendor-requests.ts';
import { decodeCursor, encodeCursor } from '../../src/providers/graph/links.ts';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { graphFailure } from '../support/fake-graph.ts';
import { mail } from '../support/mail.ts';
import { graphHome } from './support.ts';

const HOUR = 3_600_000;

test('a link is used only when it leads to the delta of this folder', () => {
  const folder = 'AQ+1/x==';
  const at = 'https://graph.microsoft.com/v1.0/me/';
  const id = encodeURIComponent(folder);
  for (const link of [`${at}mailFolders/${id}/messages/delta?$skiptoken=a%2Bb`, `${at}mailfolders('${id}')/messages/delta?$deltatoken=x`]) {
    for (const listing of [true, false]) assert.deepEqual(decodeCursor(encodeCursor({ listing, link }), folder), { listing, link });
  }
  for (const link of [
    '', 'x', `${at}mailFolders/other/messages/delta`, `${at}mailFolders/${id.toLowerCase()}/messages/delta`, `${at}messages/${id}`, `${at}mailFolders/${id}/messages/delta/x`,
    `https://user@graph.microsoft.com/v1.0/me/mailFolders/${id}/messages/delta`, `http://graph.microsoft.com/v1.0/me/mailFolders/${id}/messages/delta`,
    `https://graph.microsoft.com.evil.test/v1.0/me/mailFolders/${id}/messages/delta`,
  ]) assert.throws(() => decodeCursor(encodeCursor({ listing: false, link }), folder), { code: 'protocol_error' }, link);
});

test('one listing round, then changes, in both forms of the links', async (t) => {
  for (const linkForm of ['parentheses', 'segments'] as const) {
    const f = await graphHome(t);
    f.graph.linkForm = linkForm;
    f.graph.deltaPageSize = 2;
    const send = (subject: string, options = {}) => f.graph.deliver(mail({ subject }), { receivedAt: new Date(f.clock.now().getTime() - HOUR), ...options });
    const messages = ['one', 'two', 'three'].map((subject) => send(subject));
    send('draft', { isDraft: true });
    const engine = await f.engine();
    await engine.runOnce();
    assert.deepEqual(f.visible(), ['one', 'two', 'three']);
    // The listing carries the states, so nothing is asked twice.
    assert.equal(f.graph.host.count(({ url }) => url.pathname.includes('/messages/') && url.searchParams.has('$select') && !url.pathname.endsWith('delta')), 0);

    f.graph.update(messages[0]!.id, { isRead: true, flagged: true });
    f.graph.remove(messages[1]!.id);
    f.graph.move(messages[2]!.id, [...f.graph.folders.values()].find(({ name }) => name === 'Archive')!.id);
    await engine.runOnce({ force: true });
    assert.deepEqual(f.visible(), ['one']);
    assert.deepEqual(f.rows('SELECT seen, flagged FROM message_locations WHERE removed_at IS NULL'), ['1 1']);
    assert.equal(f.graph.host.requests.every(({ method, url, headers }) => matchVendorRequest('outlook', method, url.href) !== null && String(headers['prefer']).includes('IdType="ImmutableId"')), true);
  }
});

test('an expired link starts a new listing, whichever way it is refused', async (t) => {
  const f = await graphHome(t);
  const engine = await f.engine();
  const gone = f.graph.deliver(mail({ subject: 'gone' }));
  await engine.runOnce();
  let round = 1;
  for (const style of ['gone', 'syncStateNotFound'] as const) {
    f.graph.deliver(mail({ subject: style }));
    if (style === 'gone') f.graph.remove(gone.id);
    f.graph.expireDelta(style);
    assert.equal((await engine.runOnce({ force: true })).accounts[0]?.ok, true);
    assert.deepEqual(f.rows('SELECT round, listing FROM mailbox_epochs'), [`${round += 1} done`]);
  }
  assert.deepEqual(f.visible(), ['gone', 'syncStateNotFound']);
  assert.equal(f.graph.host.count(({ url }) => url.pathname.endsWith('$value')), 3);
});

test('folders by path, by id and by a name that needs quoting', async (t) => {
  const f = await graphHome(t, ['INBOX', "Kunde's Post/2026"]);
  const parent = f.graph.createFolder("Kunde's Post");
  const child = f.graph.createFolder('2026', parent.id);
  for (let i = 0; i < 12; i += 1) f.graph.createFolder(`Filler ${i}`);
  await f.services.accounts.test('a');
  f.services.accounts.addMailbox('a', `id:${child.id}`);
  await f.services.accounts.test('a');
  for (const path of ['id:unknown', "Kunde's Post/2027", 'Nowhere']) {
    f.services.accounts.addMailbox('a', path);
    await assert.rejects(f.services.accounts.test('a'), { code: 'mailbox_missing' });
    f.services.accounts.removeMailbox('a', path);
  }
  f.graph.deliver(mail({ subject: 'in the folder' }), { folderId: child.id });
  const engine = await f.engine();
  await engine.runOnce();
  assert.deepEqual(f.visible(), ['in the folder']);
  f.graph.deleteFolder(child.id);
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.ok, true);
  assert.deepEqual(f.rows('SELECT error_code FROM mailboxes WHERE error_code IS NOT NULL'), ['mailbox_missing', 'mailbox_missing']);
});

test('a foreign link is never requested, and Retry-After decides the next attempt', async (t) => {
  const f = await graphHome(t);
  const engine = await f.engine();
  f.graph.shapeDelta = (answer) => ({ ...answer, '@odata.deltaLink': 'https://evil.test/v1.0/me/mailFolders/x/messages/delta' });
  assert.equal((await engine.runOnce()).accounts[0]?.errorCode, 'protocol_error');
  assert.deepEqual(f.net.escaped, []);
  f.graph.shapeDelta = (answer) => answer;
  f.graph.host.intercept = () => graphFailure(429, 'TooManyRequests', { 'retry-after': '7200' });
  await engine.runOnce({ force: true });
  assert.equal(f.status(), 'backoff rate_limited');
  assert.deepEqual(f.rows('SELECT next_attempt_at FROM account_status'), [String(f.clock.now().getTime() + 7_200_000)]);
});

test('a forced run keeps the time the server asked to wait, but not the ordinary backoff', async (t) => {
  const f = await graphHome(t);
  const engine = await f.engine();
  const forced = async () => (await engine.runOnce({ force: true })).accounts;
  f.graph.host.intercept = () => graphFailure(503, 'ServiceUnavailable');
  assert.equal((await engine.runOnce()).accounts[0]?.ok, false);
  f.graph.host.intercept = () => graphFailure(429, 'TooManyRequests', { 'retry-after': '7200' });
  assert.equal((await forced())[0]?.errorCode, 'rate_limited');
  f.graph.host.intercept = () => undefined;
  const requests = f.net.sent.length;
  await f.clock.advance(7_199_000);
  assert.deepEqual(await forced(), [{ accountId: 'a', ok: false, errorCode: 'rate_limited', stored: 0 }]);
  assert.equal(f.net.sent.length, requests);
  assert.equal(f.status(), 'backoff rate_limited');
  await f.clock.advance(1_000);
  assert.deepEqual(await forced(), [{ accountId: 'a', ok: true, errorCode: null, stored: 0 }]);
});

test('an account that has to wait still triages and notifies in a forced run', async (t) => {
  const f = await graphHome(t);
  const channels = await FakeChannels.start(f.net);
  await f.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
  const first = await f.engine();
  await first.runOnce();
  f.graph.deliver(mail({ subject: 'stored before', to: f.graph.address, text: 'Shall we meet?', headers: ['X-Priority: 1'] }));
  const doomed = await f.engine({ checkpoint: (name) => { if (name === 'triage.started') throw new Error('crash'); } });
  await assert.rejects(doomed.runOnce({ force: true }), /crash/);
  f.db.prepare("UPDATE account_status SET state = 'backoff', error_code = NULL, next_attempt_at = ?1, retry_after_until = ?1").run(f.clock.now().getTime() + HOUR);
  const requests = f.graph.host.requests.length;
  const engine = await f.engine();
  assert.deepEqual((await engine.runOnce({ force: true })).accounts, [{ accountId: 'a', ok: false, errorCode: 'rate_limited', stored: 0 }]);
  assert.equal(f.graph.host.requests.length, requests);
  assert.deepEqual([f.notifier.delivered.length, channels.webhook.requests.length], [1, 1]);
});
