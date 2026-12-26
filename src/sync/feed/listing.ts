import { LIMITS } from '../../domain/contracts/limits.ts';
import type { Checker } from './check.ts';
import type { FeedContext } from './cycle.ts';
import type { FeedEpoch } from './ports.ts';

/** Ends a first listing once every message that could belong to the newest ones was looked at. Until then its old mail waits. */
export async function chooseNewest(context: FeedContext, checker: Checker, epoch: FeedEpoch): Promise<void> {
  const { deps, owner, account, commit } = context;
  const { store } = deps;
  if (!epoch.first || epoch.listing === 'done') return;
  if (deps.newestFirst) {
    const cut = await findCut(context, checker, epoch);
    if (cut !== undefined && epoch.listing === 'choosing') await commit(() => store.finishByPosition(owner, epoch.id, cut));
    return;
  }
  // The listing told the times. A message that nobody could look at yet might be one of the newest.
  const open = store.toCheck(account.id).some((row) => checker.isFresh(row) && store.row(epoch.id, row.remoteId)?.state === 'check');
  if (epoch.listing === 'choosing' && !open) await commit(() => store.finishByTime(owner, epoch.id, LIMITS.backfillMaxMessages));
}

/**
 * Reads states from the newest message on, until enough of them turn out to be old mail. Returns the position of the
 * last one, null when the listing ends before, or undefined when this cycle could not get there.
 */
async function findCut({ deps }: FeedContext, checker: Checker, epoch: FeedEpoch): Promise<number | null | undefined> {
  let old = 0;
  for (const listed of deps.store.listed(epoch)) {
    let row = listed;
    if (row.state === 'check' && checker.isFresh(row)) {
      if (!(await checker.check(row))) return undefined;
      row = deps.store.row(epoch.id, row.remoteId) ?? row;
    }
    if ((row.state === 'pending' || row.state === 'stored') && row.receivedAt !== null && row.receivedAt < epoch.liveAfter) old += 1;
    if (old === LIMITS.backfillMaxMessages) return row.position;
  }
  return null;
}
