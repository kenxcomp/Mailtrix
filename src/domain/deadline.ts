import { LIMITS } from './contracts/limits.ts';

/** No delay longer than this is ever stored. */
export const latestDeadline = (now: number): number => now + LIMITS.retryAfterCapMs;

/**
 * When a stored deadline is really due. One that is further ahead than any delay was stored before the clock was set
 * back, and counts as due. Shortening it to the longest delay would not help: it would move on with every reading.
 */
export const dueTime = (deadline: number, now: number, latest = latestDeadline(now)): number => (deadline > latest ? 0 : deadline);
