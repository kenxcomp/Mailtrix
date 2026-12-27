import assert from 'node:assert/strict';
import test from 'node:test';
import { hub } from './hub-harness.ts';
import { hourly } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

const cases = [
  ['0,30 13-14 * JUN MON', '2026-06-15T13:00:00Z', '2026-06-15T13:30:00Z', '2026-06-15T14:00:00Z'],
  ['*/15 * * * *', '2026-06-15T12:15:00Z', '2026-06-15T12:30:00Z', '2026-06-15T12:45:00Z'],
  ['0 0 16 * 7', '2026-06-16T00:00:00Z', '2026-06-21T00:00:00Z', '2026-06-28T00:00:00Z'],
  ['0 0 29 FEB *', '2028-02-29T00:00:00Z', '2032-02-29T00:00:00Z', '2036-02-29T00:00:00Z'],
  ['@hourly', '2026-06-15T13:00:00Z', '2026-06-15T14:00:00Z', '2026-06-15T15:00:00Z'],
  ['@daily', '2026-06-16T00:00:00Z', '2026-06-17T00:00:00Z', '2026-06-18T00:00:00Z'],
  ['@weekly', '2026-06-21T00:00:00Z', '2026-06-28T00:00:00Z', '2026-07-05T00:00:00Z'],
  ['@monthly', '2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z', '2026-09-01T00:00:00Z'],
] as const;

for (const [index, [cron, ...dates]] of cases.entries()) {
  test(`CRON-01 gives the next three slots for ${cron}`, bounded, async (t) => {
    const r = await hub(t);
    const id = `case-${index}`;
    r.services.schedules.add({ ...hourly, id, cron });
    assert.deepEqual(r.services.schedules.get(id).next.map(({ at }) => +at), dates.map(Date.parse));
  });
}

test('CRON-01 refuses invalid, impossible and too frequent expressions', bounded, async (t) => {
  const r = await hub(t);
  for (const cron of ['@yearly', '* * * *', '* * * * * *', '60 0 * * *', '0 24 * * *', '0 0 0 * *',
    '0 0 * 13 *', '0 0 * * FUNDAY', '0 0 31 FEB *', '*/14 * * * *', '0,50 * * * *', '0 0 * * 8', '0-59/0 * * * *']) {
    assert.throws(() => r.services.schedules.add({ ...hourly, cron }), { code: 'invalid_input' }, cron);
  }
  assert.deepEqual(r.services.schedules.list(), []);
});

for (const [timezone, start, cron, first, second] of [
  ['America/New_York', '2026-03-07T12:00:00Z', '30 2 * * *', '2026-03-08T07:30:00Z', '2026-03-09T06:30:00Z'],
  ['America/New_York', '2026-10-31T12:00:00Z', '30 1 * * *', '2026-11-01T05:30:00Z', '2026-11-02T06:30:00Z'],
  ['Europe/Berlin', '2026-10-24T12:00:00Z', '30 2 * * *', '2026-10-25T00:30:00Z', '2026-10-26T01:30:00Z'],
  ['Australia/Lord_Howe', '2026-10-03T12:00:00Z', '15 2 * * *', '2026-10-03T15:45:00Z', '2026-10-04T15:15:00Z'],
  ['Australia/Lord_Howe', '2026-04-04T12:00:00Z', '45 1 * * *', '2026-04-04T14:45:00Z', '2026-04-05T15:15:00Z'],
] as const) {
  test(`CRON-02 deals once with the clock change in ${timezone} after ${start}`, bounded, async (t) => {
    const r = await hub(t, { startMs: Date.parse(start) });
    r.services.schedules.add({ ...hourly, cron, timezone });
    const next = r.services.schedules.get(hourly.id).next;
    assert.deepEqual(next.slice(0, 2).map(({ at, timezone }) => [+at, timezone]), [[Date.parse(first), timezone], [Date.parse(second), timezone]]);
  });
}

test('CRON-02 a running engine uses the new local zone on its next tick', bounded, async (t) => {
  const r = await hub(t);
  r.services.schedules.add({ id: 'travel', kind: 'briefing', cron: '0 9 * * *', always: true });
  r.services.schedules.add({ id: 'fixed', kind: 'briefing', cron: '0 9 * * *', timezone: 'UTC', always: true });
  r.zone.name = 'America/Los_Angeles';
  await r.clock.jump(4 * 3600_000);
  await r.run();
  assert.deepEqual(r.rows('SELECT schedule_id, slot FROM schedule_runs'), [{ schedule_id: 'travel', slot: +r.clock.now() }]);
});
