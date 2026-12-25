import type { AccountConfig, MessageMeta, ParsedMessage, SecuritySignals } from '../domain/types.ts';

/** What the sync engine needs from storage. Every write is one transaction bound to the owner's generation. */
export interface Owner { id: string; generation: string }
export interface Epoch {
  id: number; mailboxId: number; uidValidity: string; lastUid: number; backfillThrough: number;
  since: number; state: 'building' | 'active';
}
export interface ReadMessage { parsed: ParsedMessage; inReplyTo: string | null; security: SecuritySignals }
export interface BatchItem { uid: number; message: ({ contentKey: string; meta: MessageMeta } & ReadMessage) | null }

export interface SyncStore {
  mailboxes(accountId: string): { id: number; path: string }[];
  currentEpoch(mailboxId: number): Epoch | null;
  hasActiveEpoch(mailboxId: number): boolean;
  oldestVisible(mailboxId: number): number | null;
  startEpoch(owner: Owner, mailboxId: number, epoch: { uidValidity: string; lastUid: number; backfillThrough: number; since: number }, now: number): Promise<Epoch>;
  resumeEpoch(owner: Owner, mailboxId: number, uidValidity: string): Promise<Epoch | null>;
  activateEpoch(owner: Owner, epoch: Epoch): Promise<Epoch>;
  /** Returns how many messages were new. */
  commitBatch(owner: Owner, epoch: Epoch, items: BatchItem[]): Promise<number>;
  failures(epochId: number): Map<number, number>;
  recordFetchFailure(owner: Owner, epochId: number, uid: number, counts: boolean): Promise<void>;
  trackedUids(epochId: number): number[];
  applyExistence(owner: Owner, epochId: number, listed: ReadonlySet<number>, now: number): Promise<void>;
  applyFlags(owner: Owner, epochId: number, rows: Iterable<MessageMeta>): Promise<void>;
  mailboxSucceeded(owner: Owner, mailboxId: number, epochId: number, now: number): Promise<void>;
  mailboxFailed(owner: Owner, mailboxId: number, code: string): Promise<void>;
}

export type SyncCheckpoint = 'sync.before_commit' | 'sync.after_commit' | 'sync.epoch_activated';

export interface SyncDeps {
  store: SyncStore;
  now: () => Date;
  /** Parses and analyzes one source. Broken content is a result, not an error. */
  read: (source: Uint8Array, complete: boolean, account: AccountConfig) => Promise<ReadMessage>;
  /** The stored form of a message that could not be fetched. */
  placeholder: (account: AccountConfig) => ReadMessage;
  checkpoint: (name: SyncCheckpoint) => Promise<void>;
}
