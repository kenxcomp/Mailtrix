import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { Clock } from '../domain/ports.ts';
import { getStatus } from '../storage/accounts.ts';
import { hasNewJobs } from '../storage/triage-store.ts';
import type { AccountWorker } from './account-worker.ts';
import type { Bell } from './bell.ts';

/** In case that nobody rings. */
const LOOK_AGAIN_MS = 5_000;

/**
 * Asks these accounts for a sync at once, and waits until each has synced since then and has no waiting triage of new mail,
 * at most `LIMITS.scheduleSyncWaitMs`. An account that needs the user, is in backoff or was told to wait is not waited for.
 * `progress` rings when a worker has done something.
 */
export async function waitForFreshMail({ db, clock, progress }: { db: DatabaseSync; clock: Clock; progress: Bell }, workers: readonly AccountWorker[], stop: AbortSignal): Promise<void> {
  const until = clock.now().getTime() + LIMITS.scheduleSyncWaitMs;
  const asked = workers.filter((worker) => canSync(worker, clock)).map((worker) => ({ worker, hasSynced: worker.requestSync() }));
  const isWaiting = ({ worker, hasSynced }: (typeof asked)[number]): boolean =>
    !worker.stopping.aborted && (hasSynced() ? hasNewJobs(db, worker.owner.id) : canSync(worker, clock));
  while (!stop.aborted) {
    const left = until - clock.now().getTime();
    // The clock may have been set back.
    if (left <= 0 || left > LIMITS.scheduleSyncWaitMs || !asked.some(isWaiting)) return;
    await progress.wait(clock, Math.min(left, LOOK_AGAIN_MS), stop);
  }
}

/** With a sync that was asked for, a worker is due now unless it is held back. */
function canSync(worker: AccountWorker, clock: Clock): boolean { return !worker.isHeldBack(clock.now().getTime()); }

/** When the account last synced, if that was before `since`: then its report can miss mail. Null if never, undefined if it is fresh. */
export function lastSyncBefore(db: DatabaseSync, accountId: string, since: number): number | null | undefined {
  const { lastSuccessAt } = getStatus(db, accountId);
  return lastSuccessAt !== null && lastSuccessAt >= since ? undefined : lastSuccessAt;
}
