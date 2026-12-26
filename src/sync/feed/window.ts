import { LIMITS } from '../../domain/contracts/limits.ts';
import type { FeedEpoch } from './ports.ts';

const DAY_MS = 86_400_000;

export interface Window { since: number; liveAfter: number }

export function firstSince(now: number): number { return now - LIMITS.backfillDays * DAY_MS; }

/** What a new listing into the same epoch covers. It must reach back to everything that may have changed since the last success. */
export function windowAfterExpiry(epoch: FeedEpoch, lastSuccessAt: number | null, oldestVisible: number | null, now: number): Window {
  if (lastSuccessAt === null) return { since: epoch.since, liveAfter: epoch.liveAfter };
  const liveAfter = lastSuccessAt - LIMITS.liveWindowMs;
  return { since: Math.min(firstSince(now), oldestVisible ?? Infinity, liveAfter), liveAfter };
}
