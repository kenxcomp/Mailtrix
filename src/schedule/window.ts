import { LIMITS } from '../domain/contracts/limits.ts';
import { latestSlot, readCron } from './cron.ts';

const { scheduleWindowMinMs, scheduleWindowMaxMs } = LIMITS;

/** Mail received before this is in no report. */
export const oldestInWindow = (now: number): number => now - scheduleWindowMaxMs;

/**
 * Since when a run shows mail of an account that its schedule has not read yet, and a run by hand of every account: since
 * the slot before `at`, which is the slot of the run or the moment it was asked for.
 */
export function windowStart(cron: string, zone: string, at: number): number {
  const before = latestSlot(readCron(cron), zone, at - scheduleWindowMaxMs, at - 1);
  return Math.min(before?.slot ?? at - scheduleWindowMaxMs, at - scheduleWindowMinMs);
}
