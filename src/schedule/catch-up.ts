import type { CatchUpMode } from '../domain/contracts/hub-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { latestSlot, nextSlot, readCron } from './cron.ts';

interface Timed { cron: string; timezone: string | null; catchUp: CatchUpMode; cursorAt: number }

/** What has to happen for one schedule now. `isMissed`: the slot is only recorded. */
export type DueSlot = { kind: 'cursor'; cursorAt: number } | { kind: 'slot'; slot: number; trigger: 'cron' | 'catch_up'; missed: number; isMissed: boolean };

/** A cursor from a time when the clock was wrong. A little ahead is possible after the clock was set back, and is waited for. */
const isWrong = (cursorAt: number, now: number): boolean => cursorAt > now + LIMITS.scheduleCursorAheadMs;

/** The newest time since the cursor, or null. However long the computer slept, it is one (plan 4A, section 6.3). `zone` is that of the computer. */
export function dueSlot({ cron, timezone, catchUp, cursorAt }: Timed, zone: string, now: number): DueSlot | null {
  if (isWrong(cursorAt, now)) return { kind: 'cursor', cursorAt: now };
  const found = latestSlot(readCron(cron), timezone ?? zone, cursorAt, now);
  if (!found) return null;
  const age = now - found.slot;
  const isLate = age > LIMITS.scheduleLateMs;
  return { kind: 'slot', ...found, trigger: isLate ? 'catch_up' : 'cron', isMissed: isLate && (catchUp === 'skip' || age > LIMITS.scheduleCatchUpMs) };
}

/** When `dueSlot` will find something, if neither the clock nor the zone changes, or null. */
export function nextDueSlot(schedule: Timed, zone: string, now: number): number | null {
  if (isWrong(schedule.cursorAt, now)) return now;
  return nextSlot(readCron(schedule.cron), schedule.timezone ?? zone, schedule.cursorAt);
}
