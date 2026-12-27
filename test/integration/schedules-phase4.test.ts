import assert from 'node:assert/strict';
import test from 'node:test';
import { hub } from './hub-harness.ts';
import { hourly, minute } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

test('SCHED-01 manages definitions and enables from the current instant', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  schedules.add(hourly);
  assert.deepEqual(schedules.list().map(({ id }) => id), [hourly.id]);
  assert.equal(schedules.get(hourly.id).next.length, 3);
  assert.throws(() => schedules.add(hourly), { code: 'conflict' });
  schedules.setEnabled(hourly.id, false);
  assert.deepEqual(schedules.get(hourly.id).next, []);
  await r.clock.jump(3 * 60 * minute);
  schedules.setEnabled(hourly.id, true);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun, null);
  assert.ok(schedules.run(hourly.id).runId);
  schedules.remove(hourly.id);
  assert.deepEqual(schedules.list(), []);
  assert.throws(() => schedules.get(hourly.id), { code: 'not_found' });
  assert.deepEqual(r.rows('SELECT id FROM schedule_runs'), []);
});

test('SCHED-01 refuses invalid definitions and more than 50 schedules', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  for (const bad of [{ id: 'UPPER' }, { title: 'x'.repeat(101) }, { prompt: 'x'.repeat(4001) },
    { timezone: 'Mars/Olympus' }, { kind: 'custom' as const }, { accountIds: [] }, { channelIds: [] }, { unansweredDays: 2 }]) {
    assert.throws(() => schedules.add({ ...hourly, ...bad }), { code: 'invalid_input' }, JSON.stringify(bad));
  }
  for (let n = 0; n < 50; n++) schedules.add({ ...hourly, id: `case-${n}` });
  assert.throws(() => schedules.add(hourly));
  assert.equal(schedules.list().length, 50);
});

test('SCHED-02 wakes to one newest slot per schedule and counts earlier slots', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  schedules.add({ ...hourly, always: true });
  schedules.add({ ...hourly, id: 'skip', catchUp: 'skip', always: true });
  schedules.add({ ...hourly, id: 'stale', cron: '0 23 * * *', always: true });
  const start = +r.clock.now();
  await r.clock.jump((3 * 24 * 60 + 10) * minute);
  await r.run();
  await r.run();
  assert.deepEqual(r.rows('SELECT schedule_id, slot, trigger, missed, state, reason FROM schedule_runs ORDER BY schedule_id'), [
    { schedule_id: hourly.id, slot: start + 72 * 60 * minute, trigger: 'catch_up', missed: 71, state: 'done', reason: null },
    { schedule_id: 'skip', slot: start + 72 * 60 * minute, trigger: 'catch_up', missed: 71, state: 'skipped', reason: 'missed' },
    { schedule_id: 'stale', slot: start + 59 * 60 * minute, trigger: 'catch_up', missed: 2, state: 'skipped', reason: 'missed' },
  ]);
  await r.clock.jump(50 * minute);
  await r.run();
  assert.equal(schedules.get('skip').lastRun?.trigger, 'cron');
  assert.equal(schedules.get('skip').lastRun?.state, 'done');
  await r.clock.jump(-60 * minute);
  await r.run();
  assert.equal(r.rows('SELECT id FROM schedule_runs').length, 5);
});

test('SCHED-06 empty and unremarkable runs suppress delivery unless always is set', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  schedules.add(hourly);
  schedules.run(hourly.id);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun?.reason, 'nothing_new');
  assert.equal(r.notifier.delivered.filter(({ kind }) => kind === 'report').length, 0);
  schedules.add({ ...hourly, id: 'always', always: true });
  schedules.run('always');
  await r.run();
  assert.equal(schedules.get('always').lastRun?.state, 'done');
  assert.equal(r.notifier.delivered.filter(({ kind }) => kind === 'report').length, 1);
});

test('SCHED-07 previews store and deliver nothing and queueing the same manual run is idempotent', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  schedules.add({ ...hourly, always: true });
  assert.equal((await schedules.preview(hourly.id)).state, 'done');
  assert.deepEqual(r.rows('SELECT id FROM schedule_runs'), []);
  assert.deepEqual(r.notifier.delivered, []);
  const first = schedules.run(hourly.id);
  assert.deepEqual(schedules.run(hourly.id), first);
  assert.deepEqual(r.rows('SELECT trigger, slot, state FROM schedule_runs'), [{ trigger: 'manual', slot: null, state: 'pending' }]);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun?.state, 'done');
  assert.equal(r.notifier.delivered.filter(({ kind }) => kind === 'report').length, 1);
});

test('SCHED-07 two CLI processes queue the same pending manual run and preview leaves the ledger alone', bounded, async (t) => {
  const { runCli } = await import('../support/system.ts');
  const { isolatedEnv } = await import('./write-mcp-harness.ts');
  const r = await hub(t);
  r.services.schedules.add({ ...hourly, always: true });
  const env = isolatedEnv(r.home);
  const args = ['schedule', 'run', hourly.id];
  const preview = await runCli(env, [...args, '--preview', '--json']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(r.rows('SELECT id FROM schedule_runs'), []);
  const receipts = await Promise.all([runCli(env, [...args, '--json']), runCli(env, [...args, '--json'])]);
  for (const receipt of receipts) assert.equal(receipt.code, 0, receipt.stderr);
  assert.deepEqual(JSON.parse(receipts[0]!.stdout), JSON.parse(receipts[1]!.stdout));
  assert.equal(r.rows('SELECT id FROM schedule_runs').length, 1);
  assert.deepEqual(r.notifier.delivered, []);
});
