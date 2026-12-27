import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { asUtc, instantOf, localTimeAt, offsetAt } from './zone.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_CHARS = 200;
const MACROS: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAY = 'day of week';
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** A parsed expression. Only the functions below look into it. */
export interface Cron {
  readonly expression: string;
  /** Of a day that counts, in minutes since midnight, in order. */
  readonly times: readonly number[];
  readonly days: ReadonlySet<number>; readonly months: ReadonlySet<number>;
  /** 0 is Sunday. */
  readonly weekdays: ReadonlySet<number>;
  /** Both kinds of days are restricted, so one match is enough. */
  readonly isEither: boolean;
}

/**
 * Five fields or a macro (plan 4A, section 6.3). `invalid_input` for anything else, and in this zone for an expression
 * without a time in the next `LIMITS.cronSearchYears` years or with two times that are too close.
 */
export function parseCron(expression: string, zone: string, now: number): Cron {
  const cron = readCron(expression);
  if (nextSlot(cron, zone, now) === null) throw new MailtrixError('invalid_input', `the cron expression has no time in the next ${LIMITS.cronSearchYears} years`);
  if (isTooDense(cron, zone, now)) throw new MailtrixError('invalid_input', `the times of the cron expression must be at least ${LIMITS.cronMinDistanceMs / MINUTE_MS} minutes apart`);
  return cron;
}

/** Without the two checks of the times. For an expression that has passed them once. */
export function readCron(expression: string): Cron {
  const text = expression.trim();
  const fields = (Object.hasOwn(MACROS, text) ? MACROS[text]! : text).split(/[ \t]+/);
  if (text.length > MAX_CHARS || fields.length !== 5) throw invalid('it needs five fields, or @hourly, @daily, @weekly or @monthly');
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const minutes = valuesOf(minute, 'minute', 0, 59);
  const hours = valuesOf(hour, 'hour', 0, 23);
  return {
    expression: text, times: hours.flatMap((h) => minutes.map((m) => h * 60 + m)),
    days: new Set(valuesOf(day, 'day of month', 1, 31)), months: new Set(valuesOf(month, 'month', 1, 12, MONTHS)), weekdays: new Set(valuesOf(weekday, WEEKDAY, 0, 7, WEEKDAYS).map((n) => n % 7)),
    // As in cron, also a step over all of them is no restriction.
    isEither: !day.startsWith('*') && !weekday.startsWith('*'),
  };
}

const invalid = (why: string) => new MailtrixError('invalid_input', `the cron expression is not valid: ${why}`);

function valuesOf(field: string, what: string, min: number, max: number, names: readonly string[] = []): number[] {
  const wrong = () => invalid(`the field for the ${what} is not a list of values, ranges and steps from ${min} to ${max}`);
  const read = (text: string): number => {
    const named = names.indexOf(text.toLowerCase());
    const value = named >= 0 ? named + min : /^\d{1,2}$/.test(text) ? Number(text) : NaN;
    if (!(value >= min && value <= max)) throw wrong();
    return value;
  };
  const found = new Set<number>();
  for (const part of field.split(',')) {
    const [range = '', step, ...rest] = part.split('/');
    const [from = '', to, ...more] = range.split('-');
    if (rest.length > 0 || more.length > 0 || (step !== undefined && (!/^[1-9]\d?$/.test(step) || (range !== '*' && to === undefined)))) throw wrong();
    const [first, last] = range === '*' ? [min, max] : what === WEEKDAY ? weekdaysOf(from, to ?? from, read) : [read(from), read(to ?? from)];
    if (first > last) throw wrong();
    for (let value = first; value <= last; value += Number(step ?? 1)) found.add(value);
  }
  return [...found].sort((a, b) => a - b);
}

/** Sunday closes the week as well as it opens it. A range from Sunday to Sunday is one day, unless it says `0-7`. */
function weekdaysOf(from: string, to: string, read: (text: string) => number): [number, number] {
  const [first, last] = [read(from), read(to)];
  const isNamed = !/^\d+$/.test(from) || !/^\d+$/.test(to);
  if (!isNamed || last % 7 !== 0) return [first, last];
  return first % 7 === 0 ? [0, 0] : [first, 7];
}

/** Days are counted as in UTC since 1970, whatever the zone. */
const dayOf = (instant: number, zone: string): number => Math.floor(asUtc(localTimeAt(instant, zone)) / DAY_MS);

function isDay({ days, months, weekdays, isEither }: Cron, day: number): boolean {
  const date = new Date(day * DAY_MS);
  if (!months.has(date.getUTCMonth() + 1)) return false;
  const [byDate, byWeekday] = [days.has(date.getUTCDate()), weekdays.has(date.getUTCDay())];
  return isEither ? byDate || byWeekday : byDate && byWeekday;
}

/** Turns local days into instants. Most days have one offset and need no search. */
class Calendar {
  readonly #zone: string;
  readonly #offsets = new Map<number, number>();
  constructor(zone: string) { this.#zone = zone; }
  #offset(day: number): number {
    let offset = this.#offsets.get(day);
    if (offset === undefined) this.#offsets.set(day, offset = offsetAt(day * DAY_MS, this.#zone));
    return offset;
  }
  /** Null within two days of a clock change. A change can move a time into the next day, so its neighbors count too. */
  steadyOffset(day: number): number | null {
    const offset = this.#offset(day - 2);
    return offset === this.#offset(day + 3) ? offset : null;
  }
  instants({ times }: Cron, day: number): number[] {
    const offset = this.steadyOffset(day);
    if (offset !== null) return times.map((minute) => day * DAY_MS + minute * MINUTE_MS - offset);
    const date = new Date(day * DAY_MS);
    const local = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
    return times.map((minute) => instantOf({ ...local, hour: Math.floor(minute / 60), minute: minute % 60 }, this.#zone));
  }
}

const searchDays = LIMITS.cronSearchYears * 366;

/** The first slot after this instant, or null if there is none in the next `LIMITS.cronSearchYears` years. */
export function nextSlot(cron: Cron, zone: string, after: number): number | null {
  const calendar = new Calendar(zone);
  const start = dayOf(after, zone);
  let found: number | null = null;
  // A time that was moved forward can lie behind one of the next day, so the search goes on a little.
  for (let day = start - 2, end = start + searchDays; day <= end; day += 1) {
    if (!isDay(cron, day)) continue;
    for (const slot of calendar.instants(cron, day)) if (slot > after && (found === null || slot < found)) { found = slot; end = Math.min(end, day + 2); }
  }
  return found;
}

/** The newest slot after `after` and not after `now`, and how many earlier ones lie between, or null. A whole day costs one step, however many slots it has. */
export function latestSlot(cron: Cron, zone: string, after: number, now: number): { slot: number; missed: number } | null {
  if (now <= after) return null;
  const calendar = new Calendar(zone);
  let count = 0;
  let newest = -Infinity;
  // Two times of a clock change that fall on one instant are one slot.
  const single = new Set<number>();
  for (let day = dayOf(after, zone) - 2, end = dayOf(now, zone) + 2; day <= end; day += 1) {
    if (!isDay(cron, day)) continue;
    const offset = calendar.steadyOffset(day);
    const [first, last] = [cron.times[0]!, cron.times.at(-1)!].map((minute) => day * DAY_MS + minute * MINUTE_MS - (offset ?? 0)) as [number, number];
    if (offset !== null && first > after && last <= now) { count += cron.times.length; newest = Math.max(newest, last); continue; }
    for (const slot of calendar.instants(cron, day)) if (slot > after && slot <= now) single.add(slot);
  }
  for (const slot of single) newest = Math.max(newest, slot);
  const all = count + single.size;
  return all === 0 ? null : { slot: newest, missed: all - 1 };
}

/** Compares the times of a day, those around midnight, and those around each clock change of the zone. */
function isTooDense(cron: Cron, zone: string, now: number): boolean {
  const least = LIMITS.cronMinDistanceMs;
  const isClose = (sorted: readonly number[]) => sorted.some((at, index) => index > 0 && at - sorted[index - 1]! < least);
  const { times } = cron;
  if (isClose(times.map((minute) => minute * MINUTE_MS))) return true;
  const isCloseAtMidnight = (times[0]! + 24 * 60 - times.at(-1)!) * MINUTE_MS < least;
  const calendar = new Calendar(zone);
  const start = dayOf(now, zone);
  let around: number[] = [];
  for (let day = start; day <= start + searchDays; day += 1) {
    const isOne = isDay(cron, day);
    if (isOne && isCloseAtMidnight && isDay(cron, day + 1)) return true;
    if (calendar.steadyOffset(day) !== null) { around = []; continue; }
    if (!isOne) continue;
    around.push(...calendar.instants(cron, day));
    if (isClose([...new Set(around)].sort((a, b) => a - b))) return true;
  }
  return false;
}
