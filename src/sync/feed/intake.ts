import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { FeedContext } from './cycle.ts';
import type { FeedEpoch, FeedMailbox } from './ports.ts';
import { firstSince, windowAfterExpiry } from './window.ts';

/**
 * Stores what the provider names for one mailbox, page by page with the cursor. Returns whether the changes were
 * read to the end, which a stop or the page limit may prevent.
 */
export async function readFeed(context: FeedContext, mailbox: FeedMailbox): Promise<boolean> {
  const { deps, session, owner, memory, commit, progress } = context;
  const { store } = deps;
  const remoteMailboxId = await session.resolveMailbox(mailbox.path);
  const open = async (): Promise<FeedEpoch> => {
    const now = deps.now().getTime();
    const since = firstSince(now);
    const { cursor, serverTime } = await session.begin(remoteMailboxId, new Date(since));
    return commit(() => store.openEpoch(owner, mailbox.id, { remoteMailboxId, cursor, since, liveAfter: serverTime.getTime() }, now));
  };
  const current = store.epoch(mailbox.id);
  let epoch = current?.remoteMailboxId === remoteMailboxId ? current : await open();

  let relisted = false;
  for (let pages = 0; pages < LIMITS.feedPagesPerCycle && !context.stop.aborted; pages += 1) {
    const { id, cursor }: FeedEpoch = epoch;
    const used = usedCursors(context, epoch);
    const page = used.has(cursor) ? null : await unlessExpired(session.page(remoteMailboxId, cursor));
    if (!page) {
      if (relisted) throw new MailtrixError('protocol_error', 'the mail service does not accept its own cursor');
      relisted = true;
      const window = windowAfterExpiry(epoch, mailbox.lastSuccessAt, store.oldestVisible(mailbox.id), deps.now().getTime());
      const { cursor: next } = await session.begin(remoteMailboxId, new Date(window.since));
      epoch = await commit(() => store.relist(owner, id, { cursor: next, ...window }));
      continue;
    }
    const listing = epoch.listing === 'reading';
    if (listing || page.items.length > 0 || page.next !== cursor) {
      epoch = await commit(() => store.commitPage(owner, id, page));
      if (page.items.length > 0) progress.committed = true;
    }
    used.add(cursor);
    if (page.done && !listing) { memory.used.delete(epoch.id); return true; }
  }
  return false;
}

/** The cursors that this process has used in the running listing or run of changes. Meeting one again means that the feed goes in a circle. */
function usedCursors({ memory }: FeedContext, epoch: FeedEpoch): Set<string> {
  const phase = `${epoch.round}:${epoch.listing === 'reading' ? 'listing' : 'changes'}`;
  let entry = memory.used.get(epoch.id);
  if (entry?.phase !== phase) memory.used.set(epoch.id, entry = { phase, cursors: new Set() });
  return entry.cursors;
}

async function unlessExpired<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof MailtrixError && error.code === 'cursor_expired') return null;
    throw error;
  }
}
