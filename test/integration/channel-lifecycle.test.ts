import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { bounded, cycle } from './harness.ts';
import { vendorRig } from './vendor-harness.ts';

for (const change of ['disable', 'remove', 'accounts', 'content', 'severity'] as const) {
  test(`CHAN-06 ${change} suppresses waiting and claimed deliveries before authorization`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    const fake = await FakeChannels.start(r.net);
    await r.add(oauth, api.address);
    await r.services.channels.add({ id: 'hook', kind: 'webhook', content: 'full', accountIds: ['gmail'] }, { url: WEBHOOK_URL });
    let mutate = false;
    const engine = await r.engine({ async checkpoint(name, { channelId }) {
      if (name !== 'notify.before_authorize' || channelId !== 'hook' || !mutate) return;
      mutate = false;
      if (change === 'disable') r.services.channels.setEnabled('hook', false);
      if (change === 'remove') await r.services.channels.remove('hook');
      if (change === 'accounts') r.services.channels.update('hook', { accountIds: [] });
      if (change === 'content') r.services.channels.update('hook', { content: 'minimal' });
      if (change === 'severity') r.services.channels.update('hook', { minSeverity: 'urgent' });
    } });
    await cycle(engine, 'gmail');
    fake.webhook.intercept = () => ({ status: 429, headers: { 'retry-after': '180' } });
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'waiting', to: api.address }));
    await cycle(engine, 'gmail');
    assert.deepEqual(r.rows("SELECT state FROM notifications WHERE channel='hook'"), [{ state: 'pending' }]);
    mutate = true;
    await r.clock.advance(1000);
    api.deliver(mail({ subject: 'claimed', to: api.address }));
    await cycle(engine, 'gmail');
    assert.equal(mutate, false);
    assert.equal(fake.webhook.requests.length, 1);
    assert.deepEqual(r.rows("SELECT state, reason FROM notifications WHERE channel='hook' ORDER BY id"), [
      { state: 'suppressed', reason: 'obsolete' }, { state: 'suppressed', reason: 'obsolete' },
    ]);
    if (change === 'remove') {
      await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
      await r.clock.advance(180_000);
      await cycle(engine, 'gmail');
      assert.equal(fake.webhook.requests.length, 1);
    }
  });
}

test('CHAN-06 a re-added account does not inherit old delivery rows or channel membership', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const fake = await FakeChannels.start(r.net);
  await r.add(oauth, api.address);
  await r.services.channels.add({ id: 'hook', kind: 'webhook', accountIds: ['gmail'] }, { url: WEBHOOK_URL });
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  fake.webhook.intercept = () => ({ status: 429 });
  api.deliver(mail({ subject: 'old', to: api.address }));
  await cycle(engine, 'gmail');
  await r.services.accounts.remove('gmail');
  await r.add(oauth, api.address);
  await r.clock.advance(60_000);
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'new', to: api.address }));
  await cycle(engine, 'gmail');
  assert.equal(fake.webhook.requests.length, 1);
  assert.deepEqual(r.rows("SELECT state FROM notifications WHERE channel='hook'"), []);
});
