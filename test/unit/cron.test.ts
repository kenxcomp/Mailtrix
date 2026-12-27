import assert from 'node:assert/strict';
import test from 'node:test';
import { latestSlot, nextSlot, parseCron, readCron } from '../../src/schedule/cron.ts';

const at = (text: string) => Date.parse(`${text}Z`);
const show = (instant: number | null) => (instant === null ? null : new Date(instant).toISOString().slice(0, 16));
const NOW = at('2026-06-15T12:00'); // a Monday
function next(expression: string, from = NOW, zone = 'UTC', count = 3): (string | null)[] {
  const cron = parseCron(expression, zone, from);
  const found = [];
  for (let slot: number | null = from; found.length < count && slot !== null;) found.push(show(slot = nextSlot(cron, zone, slot)));
  return found;
}

test('fields, names, steps and macros', () => {
  const cases: [string, string[]][] = [
    ['30 7 * * *', ['2026-06-16T07:30', '2026-06-17T07:30', '2026-06-18T07:30']],
    ['0 12 * * *', ['2026-06-16T12:00', '2026-06-17T12:00', '2026-06-18T12:00']],
    ['*/20 13-14 * * *', ['2026-06-15T13:00', '2026-06-15T13:20', '2026-06-15T13:40']],
    ['0 8 * * mon-FRI', ['2026-06-16T08:00', '2026-06-17T08:00', '2026-06-18T08:00']],
    ['0 8 * * 5-7/2', ['2026-06-19T08:00', '2026-06-21T08:00', '2026-06-26T08:00']],
    ['0 8 * * sat-sun', ['2026-06-20T08:00', '2026-06-21T08:00', '2026-06-27T08:00']],
    ...['sun-SUN', '0-0', '7-7', 'sun', '7', '0-SUN', 'sun-0', '7-sun', 'SUN-7', '0-sun/2'].map((day): [string, string[]] => [`0 8 * * ${day}`, ['2026-06-21T08:00', '2026-06-28T08:00', '2026-07-05T08:00']]),
    ['0 8 * * 0-7', ['2026-06-16T08:00', '2026-06-17T08:00', '2026-06-18T08:00']], ['0 8 * * 6-sun', ['2026-06-20T08:00', '2026-06-21T08:00', '2026-06-27T08:00']], ['0 8 * * sun-1', ['2026-06-21T08:00', '2026-06-22T08:00', '2026-06-28T08:00']],
    ['0 8 31 * *', ['2026-07-31T08:00', '2026-08-31T08:00', '2026-10-31T08:00']],
    ['0 8 1,15 jan,JUL *', ['2026-07-01T08:00', '2026-07-15T08:00', '2027-01-01T08:00']],
    // Both restricted: either. A star with a step is not a restriction: both.
    ['0 8 20 * 3', ['2026-06-17T08:00', '2026-06-20T08:00', '2026-06-24T08:00']],
    ['0 8 */2 * 3', ['2026-06-17T08:00', '2026-07-01T08:00', '2026-07-15T08:00']],
    ['0 0 29 2 *', ['2028-02-29T00:00', '2032-02-29T00:00', '2036-02-29T00:00']],
    ['@hourly', ['2026-06-15T13:00', '2026-06-15T14:00', '2026-06-15T15:00']], ['@daily', ['2026-06-16T00:00', '2026-06-17T00:00', '2026-06-18T00:00']],
    ['@weekly', ['2026-06-21T00:00', '2026-06-28T00:00', '2026-07-05T00:00']], ['@monthly', ['2026-07-01T00:00', '2026-08-01T00:00', '2026-09-01T00:00']],
  ];
  for (const [expression, expected] of cases) assert.deepEqual(next(expression), expected, expression);
});

test('anything else is refused', () => {
  for (const expression of ['', '* * * *', '0 8 * * * *', '@yearly', '@reboot', '60 * * * *', '0 24 * * *', '0 0 0 * *', '0 0 32 * *', '0 0 * 13 *', '0 0 * * 8', '0 8 * * mon-', '0 8 * * fri-mon', '0 8 * * 7-0', '0 8 * * 5-0', '0 8 * * 7-mon', '5-1 * * * *', '*/0 * * * *', '0/20 * * * *', '1-5/2/2 0 * * *', '1,,2 0 * * *',
    '-1 0 * * *', '1.5 0 * * *', '0x1 0 * * *', '0 8 L * *', '0 8 * * 1#2', '? 8 * * *', '0 jan * * *', '0 0 30 2 *', '0 0 31 4,6 *', '* * * * *', '*/10 * * * *', '0,14 8 * * *', '55,0 0,23 * * *', `${'0,'.repeat(200)}0 8 * * *`]) {
    assert.throws(() => parseCron(expression, 'UTC', NOW), { code: 'invalid_input' }, expression);
  }
  for (const expression of ['*/15 * * * *', '0,15 8 * * *', '55,0 0,23 * * 1', '59 23 29 2 *']) parseCron(expression, 'UTC', NOW);
});

test('a clock change moves, joins or keeps a slot, and counts for the distance', () => {
  const zone = 'Europe/Berlin';
  assert.deepEqual(next('30 2 * * *', at('2026-03-28T00:00'), zone), ['2026-03-28T01:30', '2026-03-29T01:30', '2026-03-30T00:30']);
  // 02:00 becomes 03:00, which is a slot of its own on other days.
  assert.deepEqual(next('0 2,3 * * *', at('2026-03-28T12:00'), zone, 4), ['2026-03-29T01:00', '2026-03-30T00:00', '2026-03-30T01:00', '2026-03-31T00:00']);
  assert.deepEqual(next('30 2 * * *', at('2026-10-24T12:00'), zone, 2), ['2026-10-25T00:30', '2026-10-26T01:30'], 'only the first of both');
  assert.deepEqual(next('30 * * * *', at('2026-10-25T00:00'), zone, 3), ['2026-10-25T00:30', '2026-10-25T02:30', '2026-10-25T03:30']);
  // 02:15 becomes 02:45, five minutes after 02:40.
  assert.throws(() => parseCron('15,40 2 * * *', 'Australia/Lord_Howe', NOW), { code: 'invalid_input' });
  parseCron('15,40 2 * * *', zone, NOW);
});

test('the newest slot of a pause and the number of those before it', () => {
  const latest = (expression: string, after: string, now: string, zone = 'UTC') => { const found = latestSlot(readCron(expression), zone, at(after), at(now)); return found && [show(found.slot), found.missed]; };
  assert.equal(latest('0 8 * * *', '2026-06-15T08:00', '2026-06-16T07:59'), null);
  assert.deepEqual(latest('0 8 * * *', '2026-06-15T08:00', '2026-06-16T08:00'), ['2026-06-16T08:00', 0]);
  assert.deepEqual(latest('0 8 * * *', '2026-06-01T08:00', '2026-06-16T09:00'), ['2026-06-16T08:00', 14]);
  assert.equal(latest('0 8 * * *', '2026-06-16T09:00', '2026-06-15T09:00'), null);
  assert.deepEqual(latest('0 2,3 * * *', '2026-03-28T12:00', '2026-03-30T12:00', 'Europe/Berlin'), ['2026-03-30T01:00', 2]);
  assert.deepEqual(latest('0 0 29 2 *', '2020-01-01T00:00', '2026-06-15T00:00'), ['2024-02-29T00:00', 1]);
  // The same as one after the other, in any zone.
  for (const zone of ['UTC', 'America/New_York', 'Australia/Lord_Howe', 'America/Santiago']) for (const expression of ['*/30 * * * *', '10 1-3 * * *', '0 0,23 * * 1-5']) {
    const [after, now] = [at('2026-02-03T04:05'), at('2026-11-20T21:22')];
    const cron = readCron(expression);
    const all: number[] = [];
    for (let slot = nextSlot(cron, zone, after); slot !== null && slot <= now; slot = nextSlot(cron, zone, slot)) all.push(slot);
    assert.deepEqual(latestSlot(cron, zone, after, now), { slot: all.at(-1), missed: all.length - 1 }, `${zone} ${expression}`);
  }
  const start = performance.now();
  assert.equal(latestSlot(readCron('*/15 * * * *'), 'UTC', 0, at('2026-01-01T00:00'))?.missed, 20_454 * 96 - 1);
  assert.ok(performance.now() - start < 2_000);
});
