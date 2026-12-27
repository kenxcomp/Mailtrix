import assert from 'node:assert/strict';
import test from 'node:test';
import { instantOf, isZone, localTimeAt, systemZone, type LocalTime } from '../../src/schedule/zone.ts';

const local = (text: string): LocalTime => { const [year, month, day, hour, minute] = text.split(/\D/).map(Number) as [number, number, number, number, number]; return { year, month, day, hour, minute }; };
const utc = (text: string, zone: string) => new Date(instantOf(local(text), zone)).toISOString().slice(0, 16);

test('a local time is one instant, also when the zone skips or repeats it', () => {
  const cases: [string, string, string][] = [
    ['2026-06-15 07:30', 'UTC', '2026-06-15T07:30'], ['2026-06-15 07:30', 'Asia/Kolkata', '2026-06-15T02:00'],
    // Forward: 02:30 does not exist and becomes 03:30.
    ['2026-03-08 02:30', 'America/New_York', '2026-03-08T07:30'], ['2026-03-29 02:00', 'Europe/Berlin', '2026-03-29T01:00'], ['2026-03-29 03:00', 'Europe/Berlin', '2026-03-29T01:00'],
    // Back: the first 01:30, the first 02:30.
    ['2026-11-01 01:30', 'America/New_York', '2026-11-01T05:30'], ['2026-10-25 02:30', 'Europe/Berlin', '2026-10-25T00:30'], ['2026-10-25 03:00', 'Europe/Berlin', '2026-10-25T02:00'],
    // Half an hour, midnight, and a day that never was.
    ['2026-10-04 02:15', 'Australia/Lord_Howe', '2026-10-03T15:45'], ['2026-04-05 01:45', 'Australia/Lord_Howe', '2026-04-04T14:45'],
    ['2026-09-06 00:15', 'America/Santiago', '2026-09-06T04:15'], ['2011-12-30 12:00', 'Pacific/Apia', '2011-12-30T22:00'],
  ];
  for (const [time, zone, instant] of cases) assert.equal(utc(time, zone), instant, `${time} ${zone}`);
});

test('what a clock shows is the reverse', () => {
  assert.deepEqual(localTimeAt(Date.UTC(2026, 0, 1, 0, 5), 'America/New_York'), local('2025-12-31 19:05'));
  assert.deepEqual(localTimeAt(Date.UTC(2026, 0, 1, 0, 0), 'UTC'), local('2026-01-01 00:00'));
  for (const zone of ['UTC', 'Europe/Berlin', 'America/St_Johns', 'Pacific/Chatham']) for (let hour = 0; hour < 24 * 366; hour += 7) {
    const instant = Date.UTC(2026, 0, 1, hour);
    const back = instantOf(localTimeAt(instant, zone), zone);
    assert.ok(back === instant || (instant - back <= 3_600_000 && instant > back), `${zone} ${hour}`);
  }
});

test('names of zones', () => {
  assert.ok(isZone('Europe/Berlin') && isZone('UTC'));
  assert.ok(!isZone('Europe/Atlantis') && !isZone('') && !isZone('../etc'));
  assert.ok(isZone(systemZone()));
});
