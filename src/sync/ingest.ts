import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { MailSession } from '../domain/ports.ts';
import type { AccountConfig, MailboxSnapshot, MessageMeta } from '../domain/types.ts';
import { contentKey, placeholderKey } from './content-key.ts';
import type { BatchItem, Epoch, Owner, SyncDeps } from './ports.ts';

const DAY_MS = 86_400_000;
/** How many messages on each side are asked for to tell a withheld message from a server that refuses everything. */
const PROBE_NEIGHBORS = 3;

/** What one cycle may still load, over all mailboxes of the account. */
export interface Budget { messages: number; bytes: number; stored: number; committed: number }

export interface IngestContext {
  deps: SyncDeps; account: AccountConfig; owner: Owner; session: MailSession; budget: Budget;
  /** Aborted when the work was cut off from outside. Such a failure says nothing about the message. */
  aborted: AbortSignal;
  /** Set when no further batch should start. */
  stop: AbortSignal;
}

/** Loads everything new of one mailbox. `complete` is false when the budget or a stop ended it first. */
export async function ingestMailbox(context: IngestContext, mailbox: { id: number; path: string }): Promise<{ epoch: Epoch; complete: boolean }> {
  const { deps, owner, session } = context;
  let epoch = await currentEpoch(context, mailbox.id, await session.openMailbox(mailbox.path));

  if (epoch.state === 'building') {
    if (epoch.lastUid < epoch.backfillThrough) {
      const uids = await session.searchUids({ fromUid: epoch.lastUid + 1, toUid: epoch.backfillThrough, since: new Date(epoch.since) });
      if (!(await load(context, epoch, uids))) return { epoch, complete: false };
    }
    epoch = await deps.store.activateEpoch(owner, epoch);
    await deps.checkpoint('sync.epoch_activated');
  }
  const fresh = await session.searchUids({ fromUid: epoch.lastUid + 1 });
  return { epoch, complete: await load(context, epoch, fresh) };
}

/** The epoch for the reported UIDVALIDITY. Creating one fixes all its bounds (plan section 6.1). */
async function currentEpoch({ deps, owner, session }: IngestContext, mailboxId: number, { uidValidity, uidNext }: MailboxSnapshot): Promise<Epoch> {
  const { store } = deps;
  const current = store.currentEpoch(mailboxId);
  if (current?.uidValidity === uidValidity) return current;
  const known = await store.resumeEpoch(owner, mailboxId, uidValidity);
  if (known) return known;

  const now = deps.now().getTime();
  const first = !store.hasActiveEpoch(mailboxId);
  const window = now - LIMITS.backfillDays * DAY_MS;
  const since = first ? window : Math.min(window, store.oldestVisible(mailboxId) ?? window);
  const backfillThrough = Math.max(0, uidNext - 1);
  const listed = backfillThrough === 0 ? [] : await session.searchUids({ fromUid: 1, toUid: backfillThrough, since: new Date(since) });
  const wanted = first ? listed.slice(-LIMITS.backfillMaxMessages) : listed;
  return store.startEpoch(owner, mailboxId, { uidValidity, lastUid: (wanted[0] ?? backfillThrough + 1) - 1, backfillThrough, since }, now);
}

/** Loads the listed UIDs in order. False when it ended before the last one. */
async function load(context: IngestContext, epoch: Epoch, listed: number[]): Promise<boolean> {
  const { deps, budget } = context;
  // `n:*` returns the last message even when nothing is new.
  let rest = [...new Set(listed)].filter((uid) => uid > epoch.lastUid).sort((a, b) => a - b);
  const failures = deps.store.failures(epoch.id);
  while (rest.length > 0) {
    if (budget.messages <= 0 || budget.bytes <= 0 || context.stop.aborted) return false;
    const limit = Math.min(LIMITS.batchMaxMessages, budget.messages);
    // A message that failed before is loaded alone, so it cannot take others with it.
    const suspect = rest.slice(0, limit).findIndex((uid) => failures.has(uid));
    const uids = rest.slice(0, suspect < 0 ? limit : Math.max(1, suspect));
    const handled = await loadBatch(context, epoch, uids, failures);
    rest = rest.slice(handled);
  }
  return true;
}

/**
 * Fetches and commits one batch. Returns how many of `uids` were handled: the byte limit may end it early,
 * and a refused batch handles none but puts its UIDs in `failures`, so they are loaded alone.
 */
async function loadBatch(context: IngestContext, epoch: Epoch, uids: number[], failures: Map<number, number>): Promise<number> {
  const { deps, owner, session, budget } = context;
  let metadata = new Map<number, MessageMeta>();
  try {
    metadata = await session.fetchMetadata(uids);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    // The answer does not tell which message is the cause. A single UID is asked for once more below.
    if (uids.length > 1) { for (const uid of uids) failures.set(uid, 0); return 0; }
  }
  const items: BatchItem[] = [];
  let bytes = 0;
  let failure: { uid: number; error: unknown; of: 'metadata' | 'source' } | null = null;

  for (const uid of uids) {
    const exhausted = (failures.get(uid) ?? 0) >= LIMITS.uidFailureLimit;
    let meta: MessageMeta | null;
    try {
      meta = metadata.get(uid) ?? (await onlyIfListed(session, uid, async () => (await session.fetchMetadata([uid])).get(uid) ?? null));
    } catch (error) {
      if (!isRefusal(error) || !exhausted) { failure = { uid, error, of: 'metadata' }; break; }
      meta = { uid, size: 0, receivedAt: deps.now(), seen: false, flagged: false };
    }
    if (!meta) { items.push({ uid, message: null }); continue; }
    if (epoch.state === 'building' && meta.receivedAt.getTime() < epoch.since) { items.push({ uid, message: null }); continue; }
    if (exhausted) {
      // This session listed the message, so it exists. Only its source, or even its metadata, is out of reach.
      items.push({ uid, message: { contentKey: placeholderKey(epoch.mailboxId, epoch.uidValidity, uid), meta, ...deps.placeholder(context.account) } });
      continue;
    }
    const size = Math.min(meta.size, LIMITS.sourceMaxBytes);
    if (items.length > 0 && bytes + size > LIMITS.batchMaxBytes) break;
    let source: Uint8Array | null;
    try {
      source = await fetchWhole(session, uid, size);
    } catch (error) {
      failure = { uid, error, of: 'source' };
      break;
    }
    if (!source) { items.push({ uid, message: null }); continue; }
    bytes += source.length;
    items.push({ uid, message: await readSource(context, meta, source) });
  }

  if (items.length > 0) {
    await deps.checkpoint('sync.before_commit');
    budget.stored += await deps.store.commitBatch(owner, epoch, items);
    epoch.lastUid = items.at(-1)!.uid;
    budget.committed += 1;
    budget.messages -= items.length;
    budget.bytes -= bytes;
    await deps.checkpoint('sync.after_commit');
  }
  if (failure) {
    // Metadata is small, so only an answer of the server counts. An unstable network must not turn a healthy message
    // into a placeholder. Within a batch the failure may belong to the connection. The next cycle tries it alone.
    const noted = failure.of === 'source' || isRefusal(failure.error);
    const counts = noted && uids.length === 1
      && (failure.of === 'source' || await answersForOthers(session, failure.uid, deps.store.trackedUids(epoch.id)));
    if (noted && !context.aborted.aborted) await deps.store.recordFetchFailure(owner, epoch.id, failure.uid, counts);
    throw failure.error;
  }
  return items.length;
}

async function readSource({ deps, account }: IngestContext, meta: MessageMeta, source: Uint8Array): Promise<BatchItem['message']> {
  const complete = source.length < LIMITS.sourceMaxBytes || meta.size === source.length;
  return { contentKey: contentKey(source, complete, meta), meta, ...(await deps.read(source, complete, account)) };
}

/** The source up to the size limit, or null when the message is gone. `announced` is the size to expect. */
async function fetchWhole(session: MailSession, uid: number, announced: number): Promise<Uint8Array | null> {
  const fetch = () => session.fetchSource(uid, LIMITS.sourceMaxBytes);
  const read = async () => (await fetch()) ?? (await onlyIfListed(session, uid, fetch));
  const source = await read();
  if (source === null || source.length >= announced) return source;
  // Cut short, or the server announces only approximate sizes, as Exchange may do. Then a second read is the same.
  const again = await read();
  if (again !== null && Buffer.compare(source, again) !== 0) throw new MailtrixError('protocol_error', 'the server sent two different sources for one message');
  return again;
}

/**
 * True when the server returns metadata for another message of the open mailbox. Without that, a refusal may concern
 * all of them, and counting it would replace healthy mail with placeholders one by one. Asked for one at a time,
 * because a neighbor may be withheld too. Later mail is searched here, because it may be beyond the backfill.
 */
async function answersForOthers(session: MailSession, withheld: number, tracked: number[]): Promise<boolean> {
  const answers = async (uids: number[]) => {
    for (const uid of uids) {
      try {
        if ((await session.fetchMetadata([uid])).has(uid)) return true;
      } catch (error) {
        if (!isRefusal(error)) throw error;
      }
    }
    return false;
  };
  try {
    if (await answers(tracked.slice(-PROBE_NEIGHBORS).reverse())) return true;
    const later = (await session.searchUids({ fromUid: withheld + 1 })).filter((uid) => uid > withheld);
    return await answers(later.sort((a, b) => a - b).slice(0, PROBE_NEIGHBORS));
  } catch {
    // The caller reports the failure that led here. This one only means that nothing is proven.
    return false;
  }
}

/** The server answered, but not with what was asked for. Anything else concerns the connection. */
export function isRefusal(error: unknown): error is MailtrixError { return error instanceof MailtrixError && error.code === 'protocol_error'; }

/**
 * For a UID that was listed but not returned: null when a new search confirms that it is gone. A server
 * that lists it and still does not return it is an error, so the cursor never passes a message silently.
 */
async function onlyIfListed<T>(session: MailSession, uid: number, fetch: () => Promise<T | null>): Promise<T | null> {
  if (!(await session.searchUids({ fromUid: uid, toUid: uid })).includes(uid)) return null;
  const result = await fetch();
  if (result === null && (await session.searchUids({ fromUid: uid, toUid: uid })).includes(uid)) {
    throw new MailtrixError('protocol_error', 'the server lists a message but does not return it');
  }
  return result;
}
