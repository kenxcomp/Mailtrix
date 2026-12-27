import { readlinkSync } from 'node:fs';
import type { LocalZone } from '../domain/ports.ts';

const DAY_MS = 86_400_000;

/** Reads the link `/etc/localtime`, because a process keeps the zone that it started with, and falls back to `Intl`. */
export const systemZone: LocalZone = () => {
  try {
    const name = /\/zoneinfo(?:\.default)?\/(.+)$/.exec(readlinkSync('/etc/localtime'))?.[1];
    if (name !== undefined && isZone(name)) return name;
  } catch { /* No such link: another system, or one that is set up in another way. */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
};

/** A local time to the minute, without a zone. `month` counts from 1. */
export interface LocalTime { year: number; month: number; day: number; hour: number; minute: number }

/** Making one is slow. Only names that `Intl` knows get in. */
const formats = new Map<string, Intl.DateTimeFormat>();
function formatOf(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formats.set(zone, format);
  }
  return format;
}

/** Whether `Intl` knows this name. */
export function isZone(name: string): boolean {
  if (name === '') return false;
  try { formatOf(name); return true; } catch { return false; }
}

/** What a clock in this zone shows at this instant. */
export function localTimeAt(instant: number, zone: string): LocalTime {
  const time: LocalTime = { year: 0, month: 0, day: 0, hour: 0, minute: 0 };
  for (const { type, value } of formatOf(zone).formatToParts(instant)) if (type in time) time[type as keyof LocalTime] = Number(value);
  return time;
}

/** The same numbers as if they were UTC. */
export const asUtc = ({ year, month, day, hour, minute }: LocalTime): number => Date.UTC(year, month - 1, day, hour, minute);

/** How far a clock in this zone is ahead of UTC at this instant, to the minute. */
export function offsetAt(instant: number, zone: string): number {
  const minute = Math.floor(instant / 60_000) * 60_000;
  return asUtc(localTimeAt(minute, zone)) - minute;
}

/** The instant of a local time. One that the zone skips moves forward by the length of the gap, and of one that occurs twice it is the first. */
export function instantOf(time: LocalTime, zone: string): number {
  const local = asUtc(time);
  // No zone is further from UTC than this, and none changes twice within these two days.
  const [before, after] = [offsetAt(local - DAY_MS, zone), offsetAt(local + DAY_MS, zone)];
  const isShown = (instant: number) => offsetAt(instant, zone) === local - instant;
  const [first, second] = before >= after ? [local - before, local - after] : [local - after, local - before];
  if (isShown(first)) return first;
  return isShown(second) ? second : local - before;
}
