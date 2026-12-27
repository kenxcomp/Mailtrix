import assert from 'node:assert/strict';
import test from 'node:test';
import { WEBHOOK_URL } from '../support/fake-channels.ts';
import { channels, hub } from './hub-harness.ts';
import { reportAccount } from './report-harness.ts';
import { hourly } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

for (const change of ['disable', 'remove and recreate', 'account generation', 'remove and re-add account'] as const) {
  test(`REPORT-03 ${change} after claim ${change === 'account generation' ? 'makes the report again and sends it once' : 'cannot send the old report'}`, bounded, async (t) => {
    let alter: (() => Promise<void>) | undefined;
    const r = await hub(t, { engine: { async checkpoint(name, { channelId }) {
      if (name === 'report.before_authorize' && channelId === 'hook' && alter) {
        const changeOnce = alter;
        alter = undefined;
        await changeOnce();
      }
    } } });
    const fake = await channels(t, r, 'full');
    await r.receive({ subject: 'Before change private marker' });
    const before = fake.webhook.requests.length;
    r.services.schedules.add({ ...hourly, accountIds: ['primary'], channelIds: ['hook'] });
    alter = async () => {
      if (change === 'disable') r.services.channels.setEnabled('hook', false);
      if (change === 'remove and recreate') {
        await r.services.channels.remove('hook');
        await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
      }
      if (change === 'account generation') await r.services.accounts.setPassword(r.account.id, r.password);
      if (change === 'remove and re-add account') {
        await r.services.accounts.remove(r.account.id);
        await r.services.accounts.add(r.account, r.password);
      }
    };
    r.services.schedules.run(hourly.id);
    await r.run();
    if (change === 'disable') r.services.channels.setEnabled('hook', true);
    await r.run();
    assert.equal(alter, undefined);
    // It is still the same account and channel, so the row is claimed again.
    assert.equal(fake.webhook.requests.slice(before).filter(({ body }) => body.includes('Before change private marker')).length, change === 'account generation' ? 1 : 0);
  });
}

for (const channel of ['native', 'hook'] as const) {
  test(`REPORT-03 narrowing a ${channel} report at authorization drops the excluded account`, bounded, async (t) => {
    let narrow: (() => void) | undefined;
    const r = await hub(t, { engine: { checkpoint(name, { channelId }) {
      if (name === 'report.before_authorize' && channelId === channel && narrow) {
        const once = narrow;
        narrow = undefined;
        once();
      }
    } } });
    const outside = await reportAccount(t, r, 'outside');
    const fake = await channels(t, r, 'full', ['primary', outside.config.id]);
    await r.run();
    outside.append('Second account private subject');
    await r.receive({ subject: 'Primary included subject' });
    const before = fake.webhook.requests.length;
    r.services.schedules.add({ ...hourly, channelIds: [channel] });
    narrow = () => r.services.channels.update(channel, { accountIds: ['primary'] });
    r.services.schedules.run(hourly.id);
    await r.run();
    await r.run();
    assert.equal(narrow, undefined);
    const requests = channel === 'native'
      ? r.notifier.delivered.filter(({ kind }) => kind === 'report').map(({ body }) => body)
      : fake.webhook.requests.slice(before).map(({ body }) => body);
    assert.equal(requests.length, 1);
    assert.doesNotMatch(requests[0]!, /Second account private subject|\boutside\b/);
  });
}

for (const fault of ['refusal', 'retry-after', 'lost answer'] as const) {
  test(`REPORT-03 webhook ${fault} follows the delivery ledger and preserves the report id`, bounded, async (t) => {
    const r = await hub(t);
    const fake = await channels(t, r);
    r.services.schedules.add({ ...hourly, always: true, channelIds: ['hook'] });
    let failed = false;
    if (fault === 'lost answer') fake.webhook.after = () => {
      if (failed) return undefined;
      failed = true;
      return 'drop';
    };
    else fake.webhook.intercept = () => {
      if (failed) return undefined;
      failed = true;
      return fault === 'refusal' ? { status: 400 } : { status: 429, headers: { 'retry-after': '90' } };
    };
    r.services.schedules.run(hourly.id);
    await r.run();
    assert.equal(fake.webhook.requests.length, 1);
    const row = r.rows('SELECT state, reason, not_before FROM schedule_deliveries')[0]!;
    if (fault === 'refusal') {
      assert.deepEqual([row.state, row.reason], ['failed', 'channel_rejected']);
      await r.clock.jump(120_000);
      await r.run();
      assert.equal(fake.webhook.requests.length, 1);
    } else {
      assert.equal(row.state, 'pending');
      const wait = Number(row.not_before) - +r.clock.now();
      assert.ok(wait >= (fault === 'retry-after' ? 90_000 : 30_000));
      await r.clock.jump(wait);
      await r.run();
      assert.equal(fake.webhook.requests.length, 2);
      assert.equal(JSON.parse(fake.webhook.requests[0]!.body).id, JSON.parse(fake.webhook.requests[1]!.body).id);
      assert.equal(r.rows('SELECT state FROM schedule_deliveries')[0]?.state, 'sent');
    }
  });
}
