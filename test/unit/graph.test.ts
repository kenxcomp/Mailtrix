import assert from 'node:assert/strict';
import test from 'node:test';
import { matchVendorRequest } from '../../src/domain/contracts/vendor-requests.ts';
import { decodeCursor, encodeCursor } from '../../src/providers/graph/links.ts';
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
