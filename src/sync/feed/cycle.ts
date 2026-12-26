import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { FeedSession } from '../../domain/ports.ts';
import type { OAuthAccountConfig } from '../../domain/types.ts';
import type { CycleResult } from '../cycle.ts';
import type { Owner } from '../ports.ts';
import { Checker } from './check.ts';
import { concernsAccount, Failures, latestFailureLast } from './failures.ts';
import { readFeed } from './intake.ts';
import { chooseNewest } from './listing.ts';
import { Loader } from './load.ts';
import type { FeedDeps, FeedMailbox, FeedMemory } from './ports.ts';

/** What this cycle has stored, also when it fails in the end. */
export interface FeedProgress { stored: number; committed: boolean }

/** Shared by the steps of one cycle. */
export interface FeedContext {
  deps: FeedDeps; account: OAuthAccountConfig; owner: Owner; session: FeedSession; memory: FeedMemory; progress: FeedProgress;
  failures: Failures;
  /** Aborted when the work was cut off or took too long. */
  signal: AbortSignal;
  /** Set when nothing new should start. */
  stop: AbortSignal;
  /** Every transaction goes through here. */
  commit: <T>(write: () => Promise<T>) => Promise<T>;
}

/**
 * One cycle of one account with a change feed. The feed only says which messages to look at. Then their current
 * state is read, and at last what is new is loaded. Every step is stored, so the next cycle goes on from anywhere.
 */
export async function runFeedCycle(
  deps: FeedDeps, connect: (signal: AbortSignal) => FeedSession, account: OAuthAccountConfig, memory: FeedMemory, progress: FeedProgress,
  options: { signal: AbortSignal; stop?: AbortSignal; deadlineMs?: number },
): Promise<CycleResult> {
  const deadline = AbortSignal.timeout(options.deadlineMs ?? LIMITS.cycleDeadlineMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const context: FeedContext = {
    deps, account, owner: { id: account.id, generation: account.generation }, session: connect(signal), memory, progress, signal, stop: options.stop ?? options.signal,
    failures: undefined as never,
    async commit(write) {
      signal.throwIfAborted();
      await deps.checkpoint('sync.before_commit');
      const result = await write();
      await deps.checkpoint('sync.after_commit');
      return result;
    },
  };
  context.failures = new Failures(context);
  try {
    const more = await run(context);
    return { stored: progress.stored, more };
  } catch (error) {
    if (!deadline.aborted || options.signal.aborted) throw error;
    // Everything so far is stored, so a slow connection that made progress simply goes on.
    if (progress.committed) return { stored: progress.stored, more: true };
    throw new MailtrixError('timeout', 'the sync took too long');
  }
}

/** Returns whether another cycle should follow at once. */
async function run(context: FeedContext): Promise<boolean> {
  const { deps, account, owner, failures, stop, commit } = context;
  const { store } = deps;
  const missing: number[] = [];
  const readToEnd: FeedMailbox[] = [];
  let broken: MailtrixError | null = null;
  let more = false;

  for (const mailbox of store.mailboxes(account.id)) {
    if (stop.aborted) return true;
    try {
      if (await readFeed(context, mailbox)) readToEnd.push(mailbox);
      else more = true;
    } catch (error) {
      if (!(error instanceof MailtrixError) || context.signal.aborted || concernsAccount(error, deps)) throw error;
      // Removed from the account while it was being read.
      if (error.code === 'not_found') continue;
      if (error.code !== 'mailbox_missing' && error.code !== 'protocol_error') throw error;
      await commit(() => store.mailboxFailed(owner, mailbox.id, error.code));
      // A mailbox that is gone does not make the account fail. An answer that makes no sense does.
      if (error.code === 'mailbox_missing') missing.push(mailbox.id);
      else broken ??= error;
    }
  }

  const checker = new Checker(context);
  await checker.checkFresh();
  for (const mailbox of store.mailboxes(account.id)) {
    const epoch = store.epoch(mailbox.id);
    if (epoch) await chooseNewest(context, checker, epoch);
  }
  // What is ready is loaded before anything that failed earlier, because that may end the cycle again.
  const loader = new Loader(context);
  let caughtUp = await loader.loadFresh();
  // One order for both kinds of request, so that neither can keep the other from its turn for ever.
  const retries = [
    ...checker.failed().map((row) => ({ remoteId: row.remoteId, retry: async () => { await checker.check(row); } })),
    ...loader.failed().map((message) => ({ remoteId: message.remoteId, retry: async () => { caughtUp &&= await loader.loadAlone(message); } })),
  ];
  for (const { retry } of latestFailureLast(retries, context.memory.failed)) await retry();
  if (!caughtUp || !(await loader.loadRest())) more = true;
  if (stop.aborted) return true;

  const unproven = await failures.conclude();
  if (store.hasRemovals(account.id)) await commit(() => store.publishRemovals(owner, missing, deps.now().getTime()));
  for (const mailbox of readToEnd) {
    if (store.epoch(mailbox.id)?.listing === 'done') await commit(() => store.mailboxSucceeded(owner, mailbox.id, deps.now().getTime()));
  }
  const failure = broken ?? unproven;
  if (failure) throw failure;
  return more;
}
