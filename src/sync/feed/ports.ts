import type { MailtrixError } from '../../domain/errors.ts';
import type { FeedItem, FeedState } from '../../domain/types.ts';
import type { Owner, ReadMessage, SyncDeps } from '../ports.ts';

/** The one epoch of a mailbox. It stays as long as the path means the same remote label or folder. */
export interface FeedEpoch {
  id: number; mailboxId: number; remoteMailboxId: string;
  /** Opaque. Everything before it is stored. */
  cursor: string;
  /** Unknown mail that was received before is ignored. */
  since: number;
  /** Mail received at or after is `live`. */
  liveAfter: number;
  /** No listing was finished yet, so the limit for old mail applies. */
  first: boolean;
  round: number;
  listing: 'reading' | 'choosing' | 'done';
}
export interface FeedMailbox { id: number; path: string; lastSuccessAt: number | null }

export type ItemState = 'check' | 'pending' | 'stored' | 'absent' | 'skipped';
/** One message in one mailbox. */
export interface FeedRow {
  remoteId: string; state: ItemState; receivedAt: number | null; failures: number;
  /** Its place in the last listing that named it. */
  position: number | null;
}
/** A message to load, joined over the mailboxes that wait for it. */
export interface PendingMessage { remoteId: string; receivedAt: number; size: number | null; failures: number; known: boolean }
/** `message` is null when the account has the message already. */
export interface LoadedMessage { remoteId: string; size: number | null; message: ReadMessage | null }

/** What the change-feed engine needs from storage. Every write is one transaction bound to the owner's generation. */
export interface FeedStore {
  mailboxes(accountId: string): FeedMailbox[];
  epoch(mailboxId: number): FeedEpoch | null;
  oldestVisible(mailboxId: number): number | null;
  /** Replaces an epoch for another remote mailbox, together with its items and locations. */
  openEpoch(owner: Owner, mailboxId: number, epoch: { remoteMailboxId: string; cursor: string; since: number; liveAfter: number }, now: number): Promise<FeedEpoch>;
  /** The cursor expired: starts the next listing into the same epoch. */
  relist(owner: Owner, epochId: number, next: { cursor: string; since: number; liveAfter: number }): Promise<FeedEpoch>;
  /** Stores what a page names together with the next cursor. */
  commitPage(owner: Owner, epochId: number, page: { items: FeedItem[]; next: string; done: boolean }): Promise<FeedEpoch>;
  /** `waits`: only an unfinished first listing names it, and nothing but its place tells its age. */
  toCheck(accountId: string): (FeedRow & { waits: boolean })[];
  /** What the current listing named, in its order. */
  listed(epoch: FeedEpoch): FeedRow[];
  row(epochId: number, remoteId: string): FeedRow | null;
  /** Applies the state of one message to every mailbox of the account. Null: it does not exist any more. */
  settle(owner: Owner, remoteId: string, state: FeedState | null): Promise<void>;
  /** Ends a first listing in the order of its positions: everything after the position `cut` is skipped, unless it is known to be live. */
  finishByPosition(owner: Owner, epochId: number, cut: number | null): Promise<void>;
  /** Ends a first listing by receive time: the newest `limit` old messages stay. */
  finishByTime(owner: Owner, epochId: number, limit: number): Promise<void>;
  /** Oldest first. Old mail of an unfinished first listing is left out. */
  toLoad(accountId: string): PendingMessage[];
  /** Returns how many messages were new. */
  commitMessages(owner: Owner, messages: LoadedMessage[], now: number): Promise<number>;
  /** After `limit` counted failures a message that is not stored becomes a placeholder, and a stored one stays as it is. */
  countFailure(owner: Owner, remoteId: string, giveUp: { limit: number; placeholder: ReadMessage; now: number }): Promise<void>;
  /** A stored message for a trial request. */
  example(accountId: string, except: readonly string[], failureLimit: number): { remoteId: string; size: number | null } | null;
  publishRemovals(owner: Owner, missing: readonly number[], now: number): Promise<void>;
  hasRemovals(accountId: string): boolean;
  mailboxSucceeded(owner: Owner, mailboxId: number, now: number): Promise<void>;
  mailboxFailed(owner: Owner, mailboxId: number, code: string): Promise<void>;
}

export interface FeedDeps extends Pick<SyncDeps, 'now' | 'read' | 'placeholder' | 'checkpoint'> {
  store: FeedStore;
  /** The provider lists the newest mail first, so the position tells the age of an id without a state. */
  newestFirst: boolean;
  /** The provider refused the account and not one request, although the code of the error does not say so. */
  refusesAccount: (error: MailtrixError) => boolean;
}

/** What one process remembers between the cycles of an account. Losing it costs only requests. */
export interface FeedMemory {
  /** Cursors already used in the current listing or run of changes, by epoch. */
  used: Map<number, { phase: string; cursors: Set<string> }>;
  /** Messages that failed before, counted or not, in the order of their latest failure. They are tried last, in this order. */
  failed: Set<string>;
}
export const newFeedMemory = (): FeedMemory => ({ used: new Map(), failed: new Set() });
