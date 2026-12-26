import assert from 'node:assert/strict';
import test from 'node:test';
import { matchVendorRequest } from '../../src/domain/contracts/vendor-requests.ts';
import { decodeCursor, encodeCursor } from '../../src/providers/gmail/cursor.ts';
import { Pacer } from '../../src/providers/gmail/pacing.ts';
import { readRaw } from '../../src/providers/gmail/session.ts';
import { gmailApiDisabled, gmailRateLimited } from '../support/fake-gmail.ts';
import { FakeClock } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { gmailHome } from './support.ts';

const HOUR = 3_600_000;
const never = new AbortController().signal;

test('cursors survive a round trip, and an unreadable one counts as expired', () => {
  for (const cursor of [{ start: '5' }, { start: '5', page: 'p' }, { start: '5', after: 9 }, { start: '5', after: 9, page: 'p' }]) {
    assert.deepEqual(JSON.parse(JSON.stringify(decodeCursor(encodeCursor(cursor)))), cursor);
  }
  for (const broken of ['', '{', '{}', '{"start":"x"}', '{"start":"5","more":1}']) assert.throws(() => decodeCursor(broken), { code: 'cursor_expired' });
});

test('the raw source is cut at the limit, with and without the end of the answer', () => {
  const source = Buffer.from('Subject: 1\r\n\r\n~~~???>>>');
  const json = JSON.stringify({ raw: source.toString('base64url') });
  const read = (text: string, max = 1000) => { const { bytes, complete } = readRaw(text, max); return [Buffer.from(bytes).toString(), complete]; };
  assert.deepEqual(read(json), [source.toString(), true]);
  assert.deepEqual(read(json.replace('"}', '\\u003d\\u003d" }')), [source.toString(), true]);
  assert.deepEqual(read(json, 7), ['Subject', false]);
  assert.deepEqual(read(json.slice(0, 8 + 8)), ['Subjec', false]);
  assert.throws(() => readRaw('{}', 10), { code: 'protocol_error' });
});

test('no minute holds more units than allowed', async () => {
  const clock = new FakeClock();
  const pacer = new Pacer(clock, 100);
  const spent: number[] = [];
  const start = clock.now().getTime();
  const work = (async () => { for (let i = 0; i < 9; i += 1) { await pacer.spend(30, never); spent.push(clock.now().getTime() - start); } })();
  for (let i = 0; i < 6; i += 1) { await new Promise((resolve) => setImmediate(resolve)); await clock.advance(30_000); }
  await work;
  assert.deepEqual(spent, [0, 0, 0, 60_000, 60_000, 60_000, 120_000, 120_000, 120_000]);
});

test('labels decide the mailboxes, the read state and the flag', async (t) => {
  const f = await gmailHome(t, ['INBOX', 'Work']);
  const work = f.gmail.createLabel('Work');
  const send = (subject: string, labels: string[], ago = HOUR) => f.gmail.deliver(mail({ subject }), { labels, receivedAt: new Date(f.clock.now().getTime() - ago) });
  const one = send('one', ['INBOX', 'UNREAD'], 3 * HOUR);
  send('two', [work, 'STARRED'], 2 * HOUR);
  send('spam', ['SPAM', 'INBOX']);
  f.gmail.sparseMinimal = true;
  const engine = await f.engine();
  assert.deepEqual(await engine.runOnce(), { accounts: [{ accountId: 'a', ok: true, errorCode: null, stored: 2 }] });
  assert.deepEqual(f.visible(), ['one', 'two']);
  assert.deepEqual(f.rows('SELECT seen, flagged FROM message_locations ORDER BY message_id'), ['0 0', '1 1']);

  f.gmail.addLabels(one.id, work);
  f.gmail.removeLabels(one.id, 'INBOX', 'UNREAD');
  await engine.runOnce({ force: true });
  assert.deepEqual(f.visible(), ['one', 'two']);
  assert.deepEqual(f.rows("SELECT b.path, l.seen FROM message_locations l JOIN mailbox_epochs e ON e.id = l.epoch_id JOIN mailboxes b ON b.id = e.mailbox_id JOIN messages m ON m.id = l.message_id WHERE m.subject = 'one' AND l.removed_at IS NULL"), ['Work 1']);
  f.gmail.trash(one.id);
  await engine.runOnce({ force: true });
  assert.deepEqual(f.visible(), ['two']);
  assert.equal(f.gmail.host.requests.filter(({ url }) => url.searchParams.get('format') === 'raw').length, 2);
  assert.equal(f.gmail.host.requests.every(({ method, url }) => matchVendorRequest('gmail', method, url.href) !== null), true);
});

test('an old history id starts a new listing, a refused page token only the changes', async (t) => {
  const f = await gmailHome(t);
  const send = (subject: string) => f.gmail.deliver(mail({ subject }), { receivedAt: f.clock.now() });
  const engine = await f.engine();
  await engine.runOnce();
  const gone = send('gone');
  await engine.runOnce({ force: true });
  send('missed');
  f.gmail.remove(gone.id);
  f.gmail.expireHistory();
  await engine.runOnce({ force: true });
  assert.deepEqual(f.visible(), ['missed']);
  assert.deepEqual(f.rows('SELECT round, listing FROM mailbox_epochs'), ['2 done']);

  f.gmail.pageSize.history = 1;
  send('three');
  send('four');
  let pages = 0;
  f.gmail.host.intercept = ({ url }) => (url.pathname.endsWith('/history') && (pages += 1) === 2 ? 'drop' : undefined);
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.errorCode, 'network_error');
  f.gmail.expirePageTokens();
  f.gmail.pageSize.history = 100;
  f.gmail.host.intercept = () => undefined;
  await engine.runOnce({ force: true });
  assert.deepEqual(f.visible(), ['missed', 'three', 'four']);
  assert.deepEqual(f.rows('SELECT round FROM mailbox_epochs'), ['2']);
});

test('refusals: a limit waits, a disabled API and an unknown label need the user', async (t) => {
  const f = await gmailHome(t);
  const engine = await f.engine();
  f.gmail.host.intercept = () => gmailRateLimited();
  await engine.runOnce();
  assert.equal(f.status(), 'backoff rate_limited');
  f.gmail.host.intercept = () => gmailApiDisabled();
  await engine.runOnce({ force: true });
  assert.equal(f.status(), 'auth_failed auth_failed');
  f.gmail.host.intercept = () => undefined;
  f.services.accounts.resume('a');
  await f.services.accounts.test('a');
  f.services.accounts.addMailbox('a', 'Nowhere');
  await assert.rejects(f.services.accounts.test('a'), { code: 'mailbox_missing' });
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.ok, true);
  assert.deepEqual(f.rows('SELECT error_code FROM mailboxes WHERE error_code IS NOT NULL'), ['mailbox_missing']);
});

test('a 503 with Retry-After for one message makes the whole account wait', async (t) => {
  for (const kind of ['state', 'source']) {
    const f = await gmailHome(t);
    const engine = await f.engine();
    await engine.runOnce();
    const [first] = ['one', 'two'].map((subject) => f.gmail.deliver(mail({ subject })));
    const asks = ({ url }: { url: URL }) => url.pathname.endsWith(`/messages/${first!.id}`) && (url.searchParams.get('format') === 'raw') === (kind === 'source');
    f.gmail.host.intercept = (request) => (asks(request) ? { status: 503, headers: { 'retry-after': '7200' } } : undefined);
    const forced = async () => (await engine.runOnce({ force: true })).accounts[0];
    assert.equal((await forced())?.errorCode, 'network_error');
    assert.equal(f.gmail.host.count(asks), 1);
    assert.equal(asks(f.gmail.host.requests.at(-1)!), true);
    assert.deepEqual(f.rows('SELECT retry_after_until FROM account_status'), [String(f.clock.now().getTime() + 7_200_000)]);
    assert.deepEqual(f.rows('SELECT max(failures) FROM remote_items'), ['0']);

    const requests = f.net.sent.length;
    await f.clock.advance(7_199_000);
    assert.deepEqual(await forced(), { accountId: 'a', ok: false, errorCode: 'network_error', stored: 0 });
    assert.equal(f.net.sent.length, requests);
    f.gmail.host.intercept = () => undefined;
    await f.clock.advance(1_000);
    assert.equal((await forced())?.ok, true);
    assert.deepEqual(f.visible().sort(), ['one', 'two']);
    assert.equal(f.status(), 'ok -');
  }
});
