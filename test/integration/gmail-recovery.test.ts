import assert from 'node:assert/strict';
import test from 'node:test';
import { mail } from '../support/mail.ts';
import { bounded, cycle } from './harness.ts';
import { firstListingExpiry, sourceOutage, vendorRig } from './vendor-harness.ts';

test('GMAIL-01 a crash at every first-feed commit preserves visible mail and notification deduplication', bounded, async (t) => {
  async function scenario(after?: number) {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    await r.add(oauth, api.address);
    api.pageSize.messages = 1;
    api.deliver(mail({ subject: 'old' }), { receivedAt: new Date(r.clock.now().getTime() - 1000) });
    api.deliver(mail({ subject: 'live', to: api.address }));
    const crash = new Error('feed checkpoint');
    let commits = 0;
    const engine = await r.engine({ checkpoint(name) {
      if (name === 'sync.after_commit' && ++commits === after) throw crash;
    } });
    let crashed = false;
    try { await cycle(engine, 'gmail'); }
    catch (error) {
      if (error !== crash) throw error;
      crashed = true;
    } finally { await engine.stop(); }
    if (crashed) {
      const restarted = await r.engine();
      await cycle(restarted, 'gmail');
      await restarted.stop();
    }
    return {
      crashed,
      rows: r.rows('SELECT subject, origin FROM messages ORDER BY subject'),
      visible: r.visible(),
      notifications: r.notifier.delivered.map(({ kind }) => kind),
    };
  }
  const { crashed, ...baseline } = await scenario();
  assert.equal(crashed, false);
  assert.deepEqual(baseline.visible, ['live', 'old']);
  assert.deepEqual(baseline.notifications, ['message']);
  for (let commit = 1; ; commit += 1) {
    const { crashed, ...recovered } = await scenario(commit);
    assert.deepEqual(recovered, baseline, `commit ${commit}`);
    if (!crashed) {
      assert.ok(commit > 1);
      break;
    }
  }
});

test('GMAIL-03 expiry recovers gap arrivals and removals without duplicating known mail', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'keep', to: api.address }));
  const gone = api.deliver(mail({ subject: 'gone', to: api.address }));
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'gap', to: api.address }));
  api.remove(gone.id);
  api.expireHistory();
  await cycle(engine, 'gmail');
  assert.deepEqual(r.visible(), ['gap', 'keep']);
  assert.equal(api.host.count(({ url }) => url.searchParams.get('format') === 'raw'), 3);
  assert.equal(r.notifier.delivered.length, 3);
});

test('GMAIL-03 after three weeks an empty mailbox recovers mail from the gap', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'gap older than fourteen days', to: api.address }));
  await r.clock.jump(21 * 86400_000);
  api.expireHistory();
  await cycle(engine, 'gmail');
  assert.deepEqual(r.visible(), ['gap older than fourteen days']);
  assert.equal(r.notifier.delivered.length, 1);
});

for (const fault of ['state', 'source'] as const) for (const reply of ['drop', { status: 503 }] as const) {
  test(`GMAIL-05 ${fault} failure needs proof from other mail before creating a placeholder (${typeof reply === 'string' ? reply : reply.status})`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    await r.add(oauth, api.address);
    const bad = api.deliver(mail({ subject: 'broken' }));
    api.host.intercept = ({ url }) => {
      if (url.pathname.endsWith('/' + bad.id) && (url.searchParams.get('format') === 'raw') === (fault === 'source')) return reply;
    };
    const engine = await r.engine();
    for (let i = 0; i < 4; i += 1) await engine.runOnce({ force: true });
    assert.deepEqual(r.rows('SELECT parse_status FROM messages'), []);
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'healthy' }));
    for (let i = 0; i < 4; i += 1) await engine.runOnce({ force: true });
    assert.deepEqual(r.rows('SELECT content_key, parse_status FROM messages WHERE content_key=?', 'gmail:' + bad.id), [
      { content_key: 'gmail:' + bad.id, parse_status: 'failed' },
    ]);
    assert.ok(r.visible().includes('healthy'));
  });
}

test('GMAIL-03 expiry during first listing retains its original live boundary and refuses a second expiry in one cycle', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  api.pageSize.messages = 1;
  api.deliver(mail({ subject: 'old-a' }), { receivedAt: new Date(r.clock.now().getTime() - 2000) });
  api.deliver(mail({ subject: 'old-b' }), { receivedAt: new Date(r.clock.now().getTime() - 1000) });
  let arrived = false;
  let changes = 0;
  api.host.intercept = ({ url }) => {
    if (url.pathname.endsWith('/messages') && url.searchParams.has('pageToken') && !arrived) {
      arrived = true;
      api.deliver(mail({ subject: 'live', to: api.address }));
      api.expireHistory();
    }
    if (url.pathname.endsWith('/history') && changes++ < 2) api.expireHistory();
  };
  const engine = await r.engine();
  const report = await engine.runOnce({ force: true });
  assert.equal(report.accounts.find(({ accountId }) => accountId === 'gmail')?.ok, false);
  assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='gmail'"), [{ state: 'backoff' }]);
  api.host.intercept = () => undefined;
  await cycle(engine, 'gmail');
  assert.deepEqual(r.visible(), ['live', 'old-a', 'old-b']);
  assert.deepEqual(r.rows("SELECT subject FROM messages WHERE origin='live'"), [{ subject: 'live' }]);
  assert.equal(r.notifier.delivered.length, 1);
});

test('GMAIL-03 an unloaded item that leaves during a cursor gap is never downloaded or visible', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  const initial = await r.engine();
  await cycle(initial, 'gmail');
  await initial.stop();
  await r.clock.advance(1000);
  const leaves = api.deliver(mail({ subject: 'leaves before load' }));
  const crash = new Error('pending item checkpoint');
  const intake = await r.engine({ checkpoint(name) {
    if (name !== 'sync.after_commit') return;
    if (r.rows("SELECT remote_id FROM remote_items WHERE remote_id=? AND state IN ('check', 'pending')", leaves.id).length) throw crash;
  } });
  await assert.rejects(intake.runOnce({ force: true }), (error) => error === crash);
  await intake.stop();
  assert.deepEqual(r.visible(), []);
  api.removeLabels(leaves.id, 'INBOX');
  api.expireHistory();
  api.deliver(mail({ subject: 'survives the gap', to: api.address }));
  await cycle(await r.engine(), 'gmail');
  assert.deepEqual(r.visible(), ['survives the gap']);
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/' + leaves.id) && url.searchParams.get('format') === 'raw'), 0);
  assert.equal(api.host.count(({ url }) => url.searchParams.get('format') === 'raw'), 1);
  assert.equal(r.notifier.delivered.length, 1);
});

test('GMAIL-01 known ids count toward the backfill cap and a temporarily unreadable live item survives it', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const other = api.createLabel('Other');
  const now = r.clock.now().getTime();
  const known = api.deliver(mail({ subject: 'known via another label' }), { labels: [other, 'INBOX', 'UNREAD'], receivedAt: new Date(now - 1000) });
  await r.add(oauth, api.address, { mailboxes: ['Other'] });
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  assert.deepEqual(r.visible(), ['known via another label']);
  const old = Array.from({ length: 500 }, (_, i) => {
    const subject = `inbox-${String(i).padStart(3, '0')}`;
    return api.deliver(mail({ subject }), { receivedAt: new Date(now - 600_000 + i * 1000) });
  });
  r.services.accounts.addMailbox('gmail', 'INBOX');
  const live = api.deliver(mail({ subject: 'unsettled live item', to: api.address }), { receivedAt: new Date(now + 1000) });
  let blocked = false;
  let listing = false;
  api.host.intercept = ({ url }) => {
    if (url.pathname.endsWith('/messages')) listing = true;
    if (!blocked && url.pathname.endsWith('/' + live.id) && ['minimal', 'full'].includes(url.searchParams.get('format') ?? '')) {
      blocked = true;
      return { status: 503 };
    }
  };
  // What was received before the listing began is old mail, so time stands still until then.
  const ticker = setInterval(() => { if (listing) void r.clock.advance(1000); }, 10);
  try {
    await engine.runOnce({ force: true });
    await cycle(engine, 'gmail');
  } finally { clearInterval(ticker); }
  assert.ok(blocked);
  assert.deepEqual(r.rows("SELECT subject FROM messages WHERE origin='live'"), [{ subject: 'unsettled live item' }]);
  assert.equal(r.visible().length, 501);
  assert.ok(!r.visible().includes('inbox-000'));
  const stored = new Set(r.rows('SELECT content_key FROM messages').map(({ content_key }) => content_key));
  assert.ok(old.slice(1).every(({ id }) => stored.has('gmail:' + id)));
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/' + known.id) && url.searchParams.get('format') === 'raw'), 1);
  assert.equal(r.notifier.delivered.length, 1);
});

test('GMAIL-03 expiry preserves unloaded mail that remains in the mailbox', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  const initial = await r.engine();
  await cycle(initial, 'gmail');
  await initial.stop();
  await r.clock.advance(1000);
  const names = ['retained first', 'retained second'];
  const messages = names.map((subject) => api.deliver(mail({ subject, to: api.address })));
  const crash = new Error('intake checkpoint');
  const interrupted = await r.engine({ checkpoint(name) {
    if (name === 'sync.after_commit' && r.rows("SELECT remote_id FROM remote_items WHERE state IN ('check','pending')").length === 2) throw crash;
  } });
  await assert.rejects(interrupted.runOnce({ force: true }), (error) => error === crash);
  await interrupted.stop();
  assert.deepEqual(r.visible(), []);
  api.expireHistory();
  await cycle(await r.engine(), 'gmail');
  assert.deepEqual(r.visible(), names);
  for (const message of messages) {
    assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/' + message.id) && url.searchParams.get('format') === 'raw'), 1);
  }
  assert.equal(r.notifier.delivered.length, 2);
});

test('GMAIL-03 expiry just after first listing preserves live origin', bounded, (t) => firstListingExpiry(t, 'gmail', 'done'));
test('GMAIL-03 expiry while choosing keeps the same newest 500', bounded, (t) => firstListingExpiry(t, 'gmail', 'choosing'));

for (const fault of ['status', 'connection'] as const) {
  test(`GMAIL-05 a complete source outage by ${fault} creates no placeholders`, bounded, (t) => sourceOutage(t, 'gmail', fault));
}
