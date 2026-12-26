import assert from 'node:assert/strict';
import test from 'node:test';
import { graphFailure } from '../support/fake-graph.ts';
import { mail } from '../support/mail.ts';
import { bounded, cycle } from './harness.ts';
import { firstListingExpiry, sourceOutage, vendorRig } from './vendor-harness.ts';

for (const expiry of ['gone', 'syncStateNotFound'] as const) {
  test(`GRAPH-03 ${expiry} rebuilds without duplicate sources and finds moves and gap mail`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const engine = await r.engine();
    await cycle(engine, 'outlook');
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'keep', to: api.address }));
    const gone = api.deliver(mail({ subject: 'move out', to: api.address }));
    await cycle(engine, 'outlook');
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'gap', to: api.address }));
    api.move(gone.id, api.createFolder('Untracked').id);
    api.expireDelta(expiry);
    await cycle(engine, 'outlook');
    assert.deepEqual(r.visible(), ['gap', 'keep']);
    assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 3);
    assert.equal(r.notifier.delivered.length, 3);
  });
}

for (const format of ['seconds', 'date'] as const) {
  test(`GRAPH-05 honors Retry-After in ${format} across due checks`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const engine = await r.engine();
    await cycle(engine, 'outlook');
    const due = r.clock.now().getTime() + 600_000;
    api.host.intercept = () => graphFailure(429, 'TooManyRequests', { 'retry-after': format === 'seconds' ? '600' : new Date(due).toUTCString() });
    await engine.runOnce({ force: true });
    assert.deepEqual(r.rows("SELECT retry_after_until FROM account_status WHERE account_id='outlook'"), [{ retry_after_until: due }]);
    const count = api.host.requests.length;
    api.host.intercept = () => undefined;
    await r.clock.advance(599_000);
    await engine.runOnce();
    assert.equal(api.host.requests.length, count);
    await r.clock.advance(1000);
    await engine.runOnce();
    assert.ok(api.host.requests.length > count);
  });
}

test('GRAPH-05 resolves nested folders and replaces an epoch when its path names another folder', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  const parent = api.createFolder('Parent');
  const first = api.createFolder('Child', parent.id);
  await r.add(oauth, api.address, { mailboxes: ['INBOX', 'Parent/Child'] });
  const engine = await r.engine();
  api.deliver(mail({ subject: 'first' }), { folderId: first.id });
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['first']);
  first.name = 'Renamed';
  await engine.runOnce({ force: true });
  assert.deepEqual(r.rows("SELECT error_code FROM mailboxes WHERE path='Parent/Child'"), [{ error_code: 'mailbox_missing' }]);
  const replacement = api.createFolder('Child', parent.id);
  api.deliver(mail({ subject: 'second' }), { folderId: replacement.id });
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['second']);
  assert.deepEqual(r.rows("SELECT remote_mailbox_id FROM mailbox_epochs e JOIN mailboxes m ON m.current_epoch_id=e.id WHERE path='Parent/Child'"), [
    { remote_mailbox_id: replacement.id },
  ]);
});

for (const reply of ['drop', { status: 503 }] as const) {
  test(`GRAPH-03 a failed MIME source becomes a placeholder only after evidence of a healthy source (${typeof reply === 'string' ? reply : reply.status})`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const bad = api.deliver(mail({ subject: 'unavailable' }));
    api.host.intercept = ({ url }) => url.pathname.endsWith('/' + encodeURIComponent(bad.id) + '/$value') ? reply : undefined;
    const engine = await r.engine();
    for (let i = 0; i < 4; i += 1) await engine.runOnce({ force: true });
    assert.deepEqual(r.visible(), []);
    api.deliver(mail({ subject: 'healthy' }));
    for (let i = 0; i < 4; i += 1) await engine.runOnce({ force: true });
    assert.deepEqual(r.rows('SELECT parse_status FROM messages WHERE content_key=?', 'graph:' + bad.id), [{ parse_status: 'failed' }]);
    assert.ok(r.visible().includes('healthy'));
  });
}

for (const folders of [['INBOX', 'Archive'], ['Archive', 'INBOX']]) {
  test(`GRAPH-02 a move stays visible across each commit with mailbox order ${folders.join(', ')}`, bounded, async (t) => {
    async function scenario(stopAt?: number) {
      const r = vendorRig(t);
      const { oauth, api } = await r.graph();
      const archive = [...api.folders.values()].find((folder) => folder.name === 'Archive')!;
      await r.add(oauth, api.address, { mailboxes: folders });
      const initial = await r.engine();
      await cycle(initial, 'outlook');
      await r.clock.advance(1000);
      const moved = api.deliver(mail({ subject: 'never hidden', to: api.address }));
      await cycle(initial, 'outlook');
      await initial.stop();
      api.deltaPageSize = 1;
      api.update(moved.id, { flagged: true });
      api.move(moved.id, archive.id);
      api.expireDelta('syncStateNotFound', archive.id);
      let count = 0;
      const crash = new Error('move checkpoint');
      const mover = await r.engine({ checkpoint(name) {
        if (name !== 'sync.after_commit') return;
        assert.deepEqual(r.visible(), ['never hidden']);
        if (++count === stopAt) throw crash;
      } });
      let crashed = false;
      try { await cycle(mover, 'outlook'); }
      catch (error) {
        if (error !== crash) throw error;
        crashed = true;
      } finally { await mover.stop(); }
      if (crashed) {
        const restarted = await r.engine({ checkpoint(name) {
          if (name === 'sync.after_commit') assert.deepEqual(r.visible(), ['never hidden']);
        } });
        await cycle(restarted, 'outlook');
        await restarted.stop();
      }
      assert.deepEqual(r.rows("SELECT m.path, l.flagged FROM message_locations l JOIN mailbox_epochs e ON e.id=l.epoch_id JOIN mailboxes m ON m.id=e.mailbox_id WHERE l.removed_at IS NULL"),
        [{ path: 'Archive', flagged: 1 }]);
      assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 1);
      assert.equal(r.notifier.delivered.length, 1);
      return crashed;
    }
    await scenario();
    for (let count = 1; ; count += 1) {
      if (!(await scenario(count))) {
        assert.ok(count > 1);
        break;
      }
    }
  });
}

for (const expiry of ['gone', 'syncStateNotFound'] as const) {
  test(`GRAPH-03 ${expiry} finds gap mail after three weeks with an empty inbox`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const engine = await r.engine();
    await cycle(engine, 'outlook');
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'gap mail', to: api.address }));
    await r.clock.jump(21 * 86_400_000);
    api.expireDelta(expiry);
    await cycle(engine, 'outlook');
    assert.deepEqual(r.visible(), ['gap mail']);
    assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 1);
    assert.equal(r.notifier.delivered.length, 1);
  });

  test(`GRAPH-03 ${expiry} rechecks unloaded mail that stayed or moved out`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const initial = await r.engine();
    await cycle(initial, 'outlook');
    await initial.stop();
    await r.clock.advance(1000);
    const kept = api.deliver(mail({ subject: 'kept', to: api.address }));
    const moved = api.deliver(mail({ subject: 'moved', to: api.address }));
    const crash = new Error('intake checkpoint');
    const interrupted = await r.engine({ checkpoint(name) {
      if (name === 'sync.after_commit' && r.rows("SELECT remote_id FROM remote_items WHERE state IN ('check','pending')").length === 2) throw crash;
    } });
    await assert.rejects(interrupted.runOnce({ force: true }), (error) => error === crash);
    await interrupted.stop();
    assert.deepEqual(r.visible(), []);
    api.move(moved.id, api.createFolder('Untracked').id);
    api.expireDelta(expiry);
    await cycle(await r.engine(), 'outlook');
    assert.deepEqual(r.visible(), ['kept']);
    assert.deepEqual(api.host.requests.filter(({ url }) => url.pathname.endsWith('/$value')).map(({ url }) => url.pathname),
      ['/v1.0/me/messages/' + encodeURIComponent(kept.id) + '/$value']);
    assert.equal(r.notifier.delivered.length, 1);
  });

  for (const times of [1, 2]) {
    test(`GRAPH-03 ${expiry} during first listing preserves origins after ${times} expiries`, bounded, async (t) => {
      const r = vendorRig(t);
      const { oauth, api } = await r.graph();
      await r.add(oauth, api.address);
      api.deltaPageSize = 1;
      const old = new Date(r.clock.now().getTime() - 1000);
      api.deliver(mail({ subject: 'old-a' }), { receivedAt: old });
      api.deliver(mail({ subject: 'old-b' }), { receivedAt: old });
      let count = 0;
      api.host.intercept = ({ url }) => {
        if (!url.searchParams.has('$skiptoken') || count === times) return;
        if (count++ === 0) api.deliver(mail({ subject: 'live', to: api.address }));
        api.expireDelta(expiry);
      };
      const engine = await r.engine();
      const report = await engine.runOnce({ force: true });
      assert.equal(count, times);
      assert.equal(report.accounts.find(({ accountId }) => accountId === 'outlook')?.ok, times === 1);
      if (times === 2) {
        assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='outlook'"), [{ state: 'backoff' }]);
        await cycle(engine, 'outlook');
      }
      assert.deepEqual(r.visible(), ['live', 'old-a', 'old-b']);
      assert.deepEqual(r.rows("SELECT subject FROM messages WHERE origin='live'"), [{ subject: 'live' }]);
      assert.equal(r.notifier.delivered.length, 1);
    });
  }
}

test('GRAPH-03 expiry just after first listing preserves live origin', bounded, (t) => firstListingExpiry(t, 'outlook', 'done'));
test('GRAPH-03 expiry while choosing keeps the same newest 500', bounded, (t) => firstListingExpiry(t, 'outlook', 'choosing'));

for (const fault of ['status', 'connection'] as const) {
  test(`GRAPH-03 a complete source outage by ${fault} creates no placeholders`, bounded, (t) => sourceOutage(t, 'outlook', fault));

  test(`GRAPH-03 an isolated state failure by ${fault} needs healthy state evidence before a placeholder`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const engine = await r.engine();
    await cycle(engine, 'outlook');
    const broken = api.deliver(mail({ subject: 'broken state' }));
    api.host.intercept = ({ url }) => url.pathname.endsWith('/' + encodeURIComponent(broken.id))
      ? (fault === 'status' ? { status: 503 } : 'drop') : undefined;
    for (let i = 0; i < 4; i += 1) await engine.runOnce({ force: true });
    assert.deepEqual(r.visible(), []);
    api.deliver(mail({ subject: 'healthy state' }));
    for (let i = 0; i < 4; i += 1) await engine.runOnce({ force: true });
    assert.deepEqual(r.rows('SELECT parse_status FROM messages WHERE content_key=?', 'graph:' + broken.id), [{ parse_status: 'failed' }]);
    assert.ok(r.visible().includes('healthy state'));
  });
}

for (const order of ['removed then present', 'present then removed'] as const) {
  test(`GRAPH-02 conflicting pages in one folder survive a crash in order: ${order}`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const initial = await r.engine();
    await cycle(initial, 'outlook');
    await r.clock.advance(1000);
    const item = api.deliver(mail({ subject: 'still present', to: api.address }));
    await cycle(initial, 'outlook');
    await initial.stop();
    api.deltaPageSize = 1;
    api.move(item.id, api.createFolder('Untracked').id);
    api.move(item.id, api.inbox.id);
    const pages: string[] = [];
    api.shapeDelta = (answer) => {
      if (!answer.value.some(({ id }) => id === item.id)) return answer;
      const natural = '@removed' in answer.value[0]!;
      const removed = order === 'removed then present' ? natural : !natural;
      pages.push(removed ? 'removed' : 'present');
      return { ...answer, value: [removed ? { id: item.id, '@removed': { reason: 'deleted' } } : { id: item.id, isRead: false }] };
    };
    const crash = new Error('between delta pages');
    const engine = await r.engine({ checkpoint(name) {
      if (name === 'sync.after_commit' && pages.length === 1) throw crash;
    } });
    await assert.rejects(engine.runOnce({ force: true }), (error) => error === crash);
    await engine.stop();
    assert.equal(pages.length, 1);
    assert.deepEqual(r.visible(), ['still present']);
    await cycle(await r.engine(), 'outlook');
    assert.deepEqual(pages, order.split(' then '));
    assert.deepEqual(r.visible(), ['still present']);
    assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 1);
    assert.equal(r.notifier.delivered.length, 1);
  });
}

for (const order of [['INBOX', 'Archive'], ['Archive', 'INBOX']]) {
  test(`GRAPH-02 a round trip stays visible at every commit with mailbox order ${order.join(', ')}`, bounded, async (t) => {
    async function scenario(stopAt?: number) {
      const r = vendorRig(t);
      const { oauth, api } = await r.graph();
      const archive = [...api.folders.values()].find(({ name }) => name === 'Archive')!;
      await r.add(oauth, api.address, { mailboxes: order });
      const initial = await r.engine();
      await cycle(initial, 'outlook');
      await r.clock.advance(1000);
      const message = api.deliver(mail({ subject: 'round trip', to: api.address }));
      await cycle(initial, 'outlook');
      await initial.stop();
      let commits = 0;
      let crashed = false;
      const crash = new Error('round-trip checkpoint');
      for (const [folder, path] of [[archive.id, 'Archive'], [api.inbox.id, 'INBOX']] as const) {
        api.move(message.id, folder);
        api.expireDelta('gone', folder);
        const observed = () => assert.deepEqual(r.visible(), ['round trip']);
        const engine = await r.engine({ checkpoint(name) {
          if (name !== 'sync.after_commit') return;
          observed();
          if (++commits === stopAt) throw crash;
        } });
        try { await cycle(engine, 'outlook'); }
        catch (error) {
          if (error !== crash) throw error;
          crashed = true;
        } finally { await engine.stop(); }
        if (commits === stopAt) {
          const recovery = await r.engine({ checkpoint(name) { if (name === 'sync.after_commit') observed(); } });
          await cycle(recovery, 'outlook');
          await recovery.stop();
        }
        assert.deepEqual(r.rows("SELECT m.path FROM message_locations l JOIN mailbox_epochs e ON e.id=l.epoch_id JOIN mailboxes m ON m.id=e.mailbox_id WHERE l.removed_at IS NULL"), [{ path }]);
      }
      assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/$value')), 1);
      assert.equal(r.notifier.delivered.length, 1);
      return crashed;
    }
    await scenario();
    for (let i = 1; ; i += 1) {
      if (!(await scenario(i))) {
        assert.ok(i > 1);
        break;
      }
    }
  });
}
