import assert from 'node:assert/strict';
import test from 'node:test';
import { dueSlot, nextDueSlot } from '../../src/schedule/catch-up.ts';
import { windowStart } from '../../src/schedule/window.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (text: string) => Date.parse(`${text}Z`);
const daily = { cron: '0 8 * * *', timezone: null, catchUp: 'latest' as const, cursorAt: at('2026-06-10T09:00') };

test('the newest slot counts, and its age decides whether it runs', () => {
  const due = (now: string, more: Partial<typeof daily> | { catchUp: 'skip' } = {}) => dueSlot({ ...daily, ...more }, 'UTC', at(now));
  assert.equal(due('2026-06-11T07:59'), null);
  const slot = (day: number, more: object) => ({ kind: 'slot', slot: at(`2026-06-${day}T08:00`), trigger: 'cron', missed: 0, isMissed: false, ...more });
  assert.deepEqual(due('2026-06-11T08:00'), slot(11, {}));
  assert.deepEqual(due('2026-06-11T08:05'), slot(11, {}), 'just on time');
  assert.deepEqual(due('2026-06-11T08:06'), slot(11, { trigger: 'catch_up' }));
  assert.deepEqual(due('2026-06-14T20:00'), slot(14, { trigger: 'catch_up', missed: 3 }));
  assert.deepEqual(due('2026-06-14T20:01'), slot(14, { trigger: 'catch_up', missed: 3, isMissed: true }));
  assert.deepEqual(due('2026-06-11T08:05', { catchUp: 'skip' }), slot(11, {}));
  assert.deepEqual(due('2026-06-11T08:06', { catchUp: 'skip' }), slot(11, { trigger: 'catch_up', isMissed: true }));
});

test('a cursor from a wrong clock becomes now, one that is a little ahead is waited for', () => {
  const now = at('2026-06-10T09:00');
  assert.deepEqual(dueSlot({ ...daily, cursorAt: now + 25 * HOUR + 1 }, 'UTC', now), { kind: 'cursor', cursorAt: now });
  assert.equal(nextDueSlot({ ...daily, cursorAt: now + 25 * HOUR + 1 }, 'UTC', now), now);
  assert.equal(dueSlot({ ...daily, cursorAt: now + 25 * HOUR }, 'UTC', now + DAY), null);
  assert.equal(nextDueSlot({ ...daily, cursorAt: now + HOUR }, 'UTC', now), at('2026-06-11T08:00'));
});

test('the zone of the schedule counts before that of the computer', () => {
  assert.equal(nextDueSlot(daily, 'Asia/Tokyo', daily.cursorAt), at('2026-06-10T23:00'));
  assert.equal(nextDueSlot({ ...daily, timezone: 'Europe/Berlin' } as never, 'Asia/Tokyo', daily.cursorAt), at('2026-06-11T06:00'));
});

test('a first report goes back to the slot before, at least an hour and at most 8 days', () => {
  const start = (cron: string, when: string) => new Date(windowStart(cron, 'UTC', at(when))).toISOString().slice(0, 16);
  assert.equal(start('0 8 * * *', '2026-06-11T08:00'), '2026-06-10T08:00');
  assert.equal(start('0 8 * * *', '2026-06-11T11:30'), '2026-06-11T08:00', 'by hand');
  assert.equal(start('0 8 * * *', '2026-06-11T08:20'), '2026-06-11T07:20');
  assert.equal(start('0,15,30,45 * * * *', '2026-06-11T08:15'), '2026-06-11T07:15');
  assert.equal(start('0 8 * * 1', '2026-06-15T08:00'), '2026-06-08T08:00');
  assert.equal(start('0 8 1 * *', '2026-06-01T08:00'), '2026-05-24T08:00');
});
