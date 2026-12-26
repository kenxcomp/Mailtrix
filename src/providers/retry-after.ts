import { LIMITS } from '../domain/contracts/limits.ts';

/** `Retry-After` as seconds or as a date, in milliseconds from `now` and capped. Null when missing, past or unreadable. */
export function retryAfterMs(header: string | undefined, now: Date): number | null {
  const text = header?.trim() ?? '';
  if (text === '') return null;
  const ms = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now.getTime();
  return Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), LIMITS.retryAfterCapMs) : null;
}
