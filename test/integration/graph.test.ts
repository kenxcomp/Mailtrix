import assert from 'node:assert/strict';
import test from 'node:test';
import { matchVendorRequest } from '../../src/domain/contracts/vendor-requests.ts';
import { MockHttpServer } from '../support/fakes.ts';

import { mail } from '../support/mail.ts';
import { answer, bounded, cycle } from './harness.ts';
import { vendorRig } from './vendor-harness.ts';

test('GRAPH-01 paged first sync chooses by receive time and applies immutable ids everywhere', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const now = r.clock.now().getTime();
  const old = Array.from({ length: 501 }, (_, i) => {
    const subject = `old-${String(i).padStart(3, '0')}`;
    return api.deliver(mail({ subject }), { receivedAt: new Date(now - 600_000 + i * 1000) });
  });
  api.deltaPageSize = 100;
  api.deliver(mail({ subject: 'too old' }), { receivedAt: new Date(now - 15 * 86400_000) });
  api.host.intercept = ({ url }) => {
    if (!url.pathname.toLowerCase().endsWith('/delta') || !url.searchParams.has('$skiptoken')) return;
    api.host.intercept = () => undefined;
    api.deliver(mail({ subject: 'live', to: api.address }));
  };
  const engine = await r.engine();
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['live', ...old.slice(1).map((_, i) => `old-${String(i + 1).padStart(3, '0')}`)]);
  assert.equal(r.notifier.delivered.length, 1);
  api.update(old[0]!.id, { flagged: true });
  await cycle(engine, 'outlook');
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 501);
  for (const { headers } of api.host.requests) assert.match(String(headers.prefer), /IdType="ImmutableId"/i);
  const initial = api.host.requests.find(({ url }) => url.pathname.toLowerCase().endsWith('/delta'))!;
  assert.equal(initial.url.searchParams.has('$filter'), false);
  assert.ok(initial.url.searchParams.has('$select'));
  assert.match(String(initial.headers.prefer), /odata.maxpagesize=100/i);
});

test('GRAPH-02 partial and conflicting changes reconcile current flags, moves, deletion and drafts', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  const archive = [...api.folders.values()].find((folder) => folder.wellKnown === 'archive')!;
  await r.add(oauth, api.address, { mailboxes: ['INBOX', archive.name] });
  const engine = await r.engine();
  await cycle(engine, 'outlook');
  await r.clock.advance(1000);
  const a = api.deliver(mail({ subject: 'moves', to: api.address }));
  const b = api.deliver(mail({ subject: 'deletes', to: api.address }));
  api.deliver(mail({ subject: 'draft', to: api.address }), { isDraft: true });
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['deletes', 'moves']);
  api.deltaPageSize = 1;
  api.update(a.id, { isRead: true, flagged: true });
  api.move(a.id, archive.id);
  api.remove(b.id);
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['moves']);
  assert.deepEqual(r.rows('SELECT seen, flagged FROM message_locations WHERE removed_at IS NULL'), [{ seen: 1, flagged: 1 }]);
  api.move(a.id, api.inbox.id);
  api.expireDelta('gone', api.inbox.id);
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['moves']);
  api.move(a.id, api.createFolder('Untracked').id);
  api.deleteFolder(archive.id);
  await engine.runOnce({ force: true });
  assert.deepEqual(r.visible(), []);
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 2);
  assert.equal(r.notifier.delivered.length, 2);
});

for (const variant of ['host', 'port', 'scheme', 'folder', 'path'] as const) for (const link of ['@odata.nextLink', '@odata.deltaLink'] as const) {
  test(`GRAPH-04 rejects a ${link} with the wrong ${variant} before sending it`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const bad = new URL(api.link(variant === 'folder' ? 'wrong-folder' : api.inbox.id, 'probe=bad'));
    if (variant === 'host') bad.hostname = 'foreign.example.test';
    if (variant === 'port') bad.port = '8443';
    if (variant === 'scheme') bad.protocol = 'http:';
    if (variant === 'path') bad.pathname = '/v1.0/me/messages';
    api.shapeDelta = (answer) => ({ value: answer.value, [link]: bad.href });
    const report = await (await r.engine()).runOnce({ force: true });
    assert.equal(report.accounts.find(({ accountId }) => accountId === 'outlook')?.errorCode, 'protocol_error');
    assert.ok(!r.net.sent.some(({ url }) => url === bad.href));
  });
}

test('GRAPH-04 consumes both documented link forms and ends a directly repeating delta', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const engine = await r.engine();
  await cycle(engine, 'outlook');
  api.linkForm = 'segments';
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'live', to: api.address }));
  await cycle(engine, 'outlook');
  await cycle(engine, 'outlook');
  const requests = api.host.requests.filter(({ url, method }) => matchVendorRequest('outlook', method, url.href)?.kind === 'graph.delta');
  assert.ok(requests.some(({ url }) => url.pathname.includes("('")));
  assert.ok(requests.some(({ url }) => url.pathname.includes('/' + encodeURIComponent(api.inbox.id) + '/')));
  const repeat = api.link(api.inbox.id, 'repeat=1');
  api.shapeDelta = () => ({ value: [], '@odata.nextLink': repeat });
  await engine.runOnce({ force: true });
  assert.deepEqual(r.visible(), ['live']);
  assert.equal(r.notifier.delivered.length, 1);
  assert.ok(api.host.count(({ url }) => url.href === repeat) < 5);
});

for (const feed of ['listing', 'changes'] as const) {
  test(`GRAPH-04 an endless ${feed} yields to triage and delivery within one sync run`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const engine = await r.engine();
    if (feed === 'changes') await cycle(engine, 'outlook');
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'live during endless feed', to: api.address }));
    api.shapeDelta = (answer, folder) => ({ value: answer.value, '@odata.nextLink': api.link(folder, 'continuation=1') });
    api.host.intercept = async ({ url }) => {
      const token = url.searchParams.get('continuation');
      if (!token) return;
      await r.clock.advance(60_000);
      return { json: { value: [], '@odata.nextLink': api.link(api.inbox.id, `continuation=${Number(token) + 1}`) } };
    };
    await engine.runOnce({ force: true });
    assert.deepEqual(r.visible(), ['live during endless feed']);
    assert.equal(r.notifier.delivered.length, 1);
    const pageCount = api.host.count(({ url }) => url.searchParams.has('continuation'));
    assert.ok(pageCount > 0 && pageCount <= 100);
  });
}

test('GRAPH-04 a cycle of opaque links cannot repeatedly request the same cursor', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  let repeats = 0;
  api.shapeDelta = (answer, folder) => ({ value: answer.value, '@odata.nextLink': api.link(folder, 'roundtrip=a') });
  api.host.intercept = ({ url }) => {
    const stage = url.searchParams.get('roundtrip');
    if (!stage) return;
    if (++repeats > 12) return { status: 503 };
    return { json: { value: [], '@odata.nextLink': api.link(api.inbox.id, `roundtrip=${stage === 'a' ? 'b' : 'a'}`) } };
  };
  await (await r.engine()).runOnce({ force: true });
  assert.ok(repeats >= 2 && repeats <= 4);
});

test('GRAPH-01 a first listing never applies the 500-message backfill limit to live mail', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const expected = Array.from({ length: 501 }, (_, i) => `live-${String(i).padStart(3, '0')}`);
  for (const subject of expected) api.deliver(mail({ subject, to: api.address }));
  const engine = await r.engine();
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), expected);
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), expected.length);
  assert.deepEqual(r.rows('SELECT DISTINCT origin FROM messages'), [{ origin: 'live' }]);
  assert.equal(r.notifier.delivered.length, 10);
  assert.deepEqual(r.rows("SELECT suppressed_count FROM notifications WHERE kind='storm'"), [{ suppressed_count: 491 }]);
});

test('GRAPH-01 the newest listing item is on the last page and only a live arrival reaches the model', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  model.reply = () => ({ body: answer() });
  await r.services.llm.add({ id: 'model', provider: 'openai-compatible', baseUrl: model.url + '/v1', model: 'fixture', runsLocally: true }, null);
  await r.add(oauth, api.address, { llmProfileId: 'model' });
  api.deltaPageSize = 1;
  const now = r.clock.now().getTime();
  api.deliver(mail({ subject: 'early backfill' }), { receivedAt: new Date(now - 4000) });
  api.deliver(mail({ subject: 'middle backfill' }), { receivedAt: new Date(now - 3000) });
  const last = api.deliver(mail({ subject: 'newest backfill' }), { receivedAt: new Date(now - 1000) });
  const pages: string[][] = [];
  api.shapeDelta = (page) => {
    pages.push(page.value.map(({ id }) => id));
    return page;
  };
  api.host.intercept = ({ url }) => {
    if (url.searchParams.has('$skiptoken')) {
      api.host.intercept = () => undefined;
      api.deliver(mail({ subject: 'live-arrival-canary', to: api.address }));
    }
  };
  await cycle(await r.engine(), 'outlook');
  assert.deepEqual(pages[2], [last.id]);
  assert.deepEqual(r.visible(), ['early backfill', 'live-arrival-canary', 'middle backfill', 'newest backfill']);
  assert.equal(model.requests.length, 1);
  assert.match(model.requests[0]!.body, /live-arrival-canary/);
  assert.equal(r.notifier.delivered.length, 1);
});

test('GRAPH-01 a crash after every first-sync commit matches uninterrupted mail, sources and delivery', bounded, async (t) => {
  async function scenario(stopAt?: number) {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    api.deltaPageSize = 1;
    const old = api.deliver(mail({ subject: 'old' }), { receivedAt: new Date(r.clock.now().getTime() - 1000) });
    const live = api.deliver(mail({ subject: 'live', to: api.address }));
    const matches = [old, live].map(({ id }) => '/v1.0/me/messages/' + encodeURIComponent(id) + '/$value');
    const crash = new Error('first-sync checkpoint');
    let commits = 0;
    const engine = await r.engine({ checkpoint(name) {
      if (name === 'sync.after_commit' && ++commits === stopAt) throw crash;
    } });
    let interrupted = false;
    try { await cycle(engine, 'outlook'); }
    catch (error) {
      if (error !== crash) throw error;
      interrupted = true;
    } finally { await engine.stop(); }
    if (interrupted) {
      const recovery = await r.engine();
      await cycle(recovery, 'outlook');
      await recovery.stop();
    }
    return {
      interrupted, visible: r.visible(), origins: r.rows('SELECT subject, origin FROM messages ORDER BY subject'),
      sources: matches.map((path) => api.host.count(({ url }) => url.pathname === path)),
      notices: r.notifier.delivered.map(({ kind, accountId, severity }) => ({ kind, accountId, severity })),
    };
  }
  const { interrupted, ...baseline } = await scenario();
  assert.equal(interrupted, false);
  assert.deepEqual(baseline.visible, ['live', 'old']);
  assert.deepEqual(baseline.origins, [{ subject: 'live', origin: 'live' }, { subject: 'old', origin: 'backfill' }]);
  assert.deepEqual(baseline.sources, [1, 1]);
  assert.deepEqual(baseline.notices, [{ kind: 'message', accountId: 'outlook', severity: 'important' }]);
  for (let i = 1; ; i += 1) {
    const { interrupted, ...result } = await scenario(i);
    assert.deepEqual(result, baseline, `commit ${i}`);
    if (!interrupted) {
      assert.ok(i > 1);
      break;
    }
  }
});
