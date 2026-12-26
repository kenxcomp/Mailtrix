import assert from 'node:assert/strict';
import test from 'node:test';
import { gmailApiDisabled, gmailRateLimited } from '../support/fake-gmail.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { answer, bounded, cycle } from './harness.ts';
import { vendorRig } from './vendor-harness.ts';

test('GMAIL-01 first listing takes the newest 500 in the window and catches arrival during paging', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const since = r.clock.now().getTime() - 14 * 86400_000;
  api.deliver(mail({ subject: 'outside' }), { receivedAt: new Date(since - 1000) });
  const old = Array.from({ length: 501 }, (_, i) => {
    const subject = `old-${String(i).padStart(3, '0')}`;
    api.deliver(mail({ subject }), { receivedAt: new Date(since + 1000 * (i + 1)) });
    return subject;
  });
  api.pageSize.messages = 250;
  let ticker: NodeJS.Timeout | undefined;
  api.host.intercept = (request) => {
    if (request.url.pathname.endsWith('/messages') && request.url.searchParams.has('pageToken')) {
      api.host.intercept = () => undefined;
      api.deliver(mail({ subject: 'live', to: api.address }));
      ticker = setInterval(() => { void r.clock.advance(1000); }, 10);
    }
  };
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  model.reply = () => ({ body: answer() });
  await r.services.llm.add({ id: 'model', provider: 'openai-compatible', baseUrl: model.url + '/v1', model: 'fixture', runsLocally: true }, null);
  await r.add(oauth, api.address, { llmProfileId: 'model' });
  const engine = await r.engine();
  try { await cycle(engine, 'gmail'); } finally { clearInterval(ticker); }
  assert.deepEqual(r.visible(), ['live', ...old.slice(1)]);
  assert.deepEqual(r.rows("SELECT subject, origin FROM messages WHERE origin='live'"), [{ subject: 'live', origin: 'live' }]);
  assert.equal(r.notifier.delivered.length, 1);
  assert.equal(model.requests.length, 1);
  assert.match(model.requests[0]!.body, /live/);
  const lists = api.host.requests.filter(({ url }) => url.pathname.endsWith('/messages'));
  assert.ok(lists.length > 1);
  for (const { url } of lists) {
    assert.equal(url.searchParams.get('labelIds'), 'INBOX');
    assert.equal(url.searchParams.get('q'), `after:${since / 1000}`);
    assert.equal(url.searchParams.get('maxResults'), '500');
  }
});

test('GMAIL-02 paged history settles current membership, removals and flags without downloading again', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  const [gone, trash, spam, returns, flags] = ['gone', 'trash', 'spam', 'returns', 'flags']
    .map((subject) => api.deliver(mail({ subject, to: api.address })));
  await cycle(engine, 'gmail');
  api.pageSize.history = 2;
  api.shapeHistory = (records) => records.flatMap((record) => [record, record]).reverse();
  api.remove(gone!.id);
  api.trash(trash!.id);
  api.addLabels(spam!.id, 'SPAM');
  api.removeLabels(returns!.id, 'INBOX');
  api.removeLabels(flags!.id, 'UNREAD');
  api.addLabels(flags!.id, 'STARRED');
  const vanished = api.deliver(mail({ subject: 'too late' }));
  api.host.intercept = ({ url }) => {
    if (url.pathname.endsWith('/' + vanished.id) && api.messages.has(vanished.id)) api.remove(vanished.id);
  };
  await cycle(engine, 'gmail');
  assert.deepEqual(r.visible(), ['flags']);
  assert.deepEqual(r.rows("SELECT seen, flagged FROM message_locations WHERE removed_at IS NULL"), [{ seen: 1, flagged: 1 }]);
  api.addLabels(returns!.id, 'INBOX');
  await cycle(engine, 'gmail');
  assert.deepEqual(r.visible(), ['flags', 'returns']);
  assert.equal(api.host.count(({ url }) => url.searchParams.get('format') === 'raw'), 5);
  assert.equal(r.notifier.delivered.length, 5);
  assert.ok(api.host.requests.some(({ url }) => url.pathname.endsWith('/history') && url.searchParams.has('pageToken')));
});

for (const [name, response] of [
  ['429', { status: 429 }], ['403 rate reason', gmailRateLimited()], ['503', { status: 503 }],
] as const) {
  test(`GMAIL-04 ${name} respects Retry-After without hiding mail`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    await r.add(oauth, api.address);
    api.deliver(mail({ subject: 'known' }), { receivedAt: new Date(r.clock.now().getTime() - 1000) });
    const engine = await r.engine();
    await cycle(engine, 'gmail');
    api.host.intercept = () => ({ ...response as object, status: name === '403 rate reason' ? 403 : Number(name), headers: { 'retry-after': '600' } });
    const at = r.clock.now().getTime();
    const result = await engine.runOnce({ force: true });
    assert.equal(result.accounts.find((account) => account.accountId === 'gmail')?.ok, false);
    assert.deepEqual(r.rows('SELECT retry_after_until FROM account_status WHERE account_id=?', 'gmail'), [{ retry_after_until: at + 600_000 }]);
    assert.deepEqual(r.visible(), ['known']);
    api.host.intercept = () => undefined;
    const count = api.host.requests.length;
    await r.clock.advance(599_000);
    await engine.runOnce();
    assert.equal(api.host.requests.length, count);
    await r.clock.advance(1000);
    await engine.runOnce();
    assert.ok(api.host.requests.length > count);
  });
}

test('GMAIL-04 a disabled API requires authentication repair', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  api.host.intercept = gmailApiDisabled;
  const engine = await r.engine();
  await engine.runOnce();
  assert.deepEqual(r.rows('SELECT state FROM account_status WHERE account_id=?', 'gmail'), [{ state: 'auth_failed' }]);
  const count = api.host.requests.length;
  await engine.runOnce({ force: true });
  assert.equal(api.host.requests.length, count);
});

test('GMAIL-05 two tracked labels share source and provider thread, preserving attachments and source limits', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const label = api.createLabel('News');
  api.sparseMinimal = true;
  await r.add(oauth, api.address, { mailboxes: ['INBOX', 'News'] });
  api.deliver(mail({ subject: 'attachment', attachments: [{ name: 'notes.txt', content: 'abc' }] }), { labels: ['INBOX', label, 'UNREAD'], threadId: 'thread-one' });
  api.deliver(mail({ subject: 'large', text: 'x'.repeat(6 * 1024 * 1024) }), { threadId: 'thread-one' });
  await cycle(await r.engine(), 'gmail');
  assert.deepEqual(r.visible(), ['attachment', 'large']);
  assert.deepEqual(r.rows('SELECT filename, size FROM attachments'), [{ filename: 'notes.txt', size: 3 }]);
  assert.deepEqual(r.rows('SELECT subject, provider_thread_id, parse_status FROM messages ORDER BY subject'), [
    { subject: 'attachment', provider_thread_id: 'thread-one', parse_status: 'ok' },
    { subject: 'large', provider_thread_id: 'thread-one', parse_status: 'partial' },
  ]);
  assert.equal(r.rows('SELECT DISTINCT thread_id FROM messages').length, 1);
  assert.equal(r.rows('SELECT uid FROM message_locations WHERE removed_at IS NULL').length, 3);
  const raw = api.host.requests.filter(({ url }) => url.searchParams.get('format') === 'raw');
  assert.equal(raw.length, 2);
  assert.ok(raw.every(({ url }) => url.searchParams.get('fields') === 'raw'));
  assert.ok(api.host.requests.some(({ url }) => url.searchParams.get('format') === 'full' && url.searchParams.has('fields')));
});

test('GMAIL-04 a busy account stays inside the Gmail per-minute unit budget', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  api.sparseMinimal = true;
  for (let i = 0; i < 85; i += 1) {
    api.deliver(mail({ subject: `quota-${i}` }), { receivedAt: new Date(r.clock.now().getTime() - 1000) });
  }
  await r.add(oauth, api.address);
  const start = r.clock.now().getTime();
  const engine = await r.engine();
  const ticker = setInterval(() => { void r.clock.advance(100); }, 20);
  try {
    await cycle(engine, 'gmail');
  } finally {
    clearInterval(ticker);
  }
  assert.equal(r.visible().length, 85);
  const unitsByMinute = new Map<number, number>();
  for (const { url, at } of api.host.requests) {
    const format = url.searchParams.get('format');
    const units = format === 'raw' || format === 'full' ? 60 : format === 'minimal' ? 20 :
      url.pathname.endsWith('/history') ? 2 : url.pathname.endsWith('/messages') ? 5 : 0;
    const minute = Math.floor((at - start) / 60_000);
    unitsByMinute.set(minute, (unitsByMinute.get(minute) ?? 0) + units);
  }
  assert.ok([...unitsByMinute.values()].every((units) => units <= 5000));
});
