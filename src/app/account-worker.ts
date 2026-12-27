import type { DatabaseSync } from 'node:sqlite';
import { createContentParser, type ContentParser } from '../content/parser.ts';
import type { ErrorCode, OAuthProviderKind } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { dueTime } from '../domain/deadline.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, Logger, MailProviderAdapter, SecurityAnalyzer } from '../domain/ports.ts';
import type { AccountConfig, AccountCycleReport, ImapAccountConfig, OAuthAccountConfig } from '../domain/types.ts';
import { UncodedLoginRefusal } from '../providers/imap/errors.ts';
import { getStatus, setStatus } from '../storage/accounts.ts';
import { FeedStorage } from '../storage/feed-store.ts';
import type { MailStore } from '../storage/mail-store.ts';
import { NoticeSearch } from '../storage/notices.ts';
import { insertAccountNotices, recoverNotifications } from '../storage/notification-store.ts';
import { recoverJobs } from '../storage/triage-store.ts';
import { StaleAccountError, type Owner, type Writer } from '../storage/writer.ts';
import { needsUser, statusAfterFailure, statusAfterSuccess, statusAfterWake } from '../sync/backoff.ts';
import { runSyncCycle, type CycleResult } from '../sync/cycle.ts';
import { runFeedCycle } from '../sync/feed/cycle.ts';
import { newFeedMemory } from '../sync/feed/ports.ts';
import type { SyncCheckpoint } from '../sync/ports.ts';
import type { Question, TriageStore } from '../triage/ports.ts';
import type { LlmRunner, RunResult } from '../triage/runner.ts';
import { triagePending } from '../triage/worker.ts';
import { ActionWorker, type ActionContext } from './action-worker.ts';
import { AttachmentWorker, type AttachmentContext } from './attachment-worker.ts';
import type { ChannelDelivery } from './channel-worker.ts';
import type { EngineCheckpoint } from './engine.ts';
import { DraftWorker } from './draft-worker.ts';
import { refusesAccount, type FeedProvider } from './feed-sessions.ts';
import { createMessageReader } from './message-reader.ts';
import { RecordedLoginFailure, type TokenSource } from './token-source.ts';
import type { Vitals } from './vitals.ts';

/** Shared by all workers. Holds no queue, slot or connection, so accounts cannot wait for each other here. */
export interface WorkerContext extends ActionContext, AttachmentContext {
  db: DatabaseSync; writer: Writer; mail: MailStore; triage: TriageStore; channels: ChannelDelivery;
  provider: MailProviderAdapter; feeds: Record<OAuthProviderKind, FeedProvider>; tokens: TokenSource; analyzer: SecurityAnalyzer; credentials: CredentialStore;
  runner: LlmRunner; clock: Clock; logger: Logger; random: () => number; vitals: Vitals;
  timings: { parseMs: number; cycleMs: number };
  reach: (name: EngineCheckpoint, accountId: string) => Promise<void>;
}

/** Work a finished step asks for. */
export type Followup = 'sync' | 'triage' | 'write' | 'act' | 'search' | 'notify';

/** Everything the engine does for one generation of one account. */
export class AccountWorker {
  readonly owner: Owner;
  onFollowup: (work: Followup) => void = () => {};
  readonly #context: WorkerContext;
  readonly #account: AccountConfig;
  readonly #parser: ContentParser;
  readonly #disposed = new AbortController();
  /** Aborted when this worker or the whole engine is cut off. */
  readonly #signal: AbortSignal;
  /** Aborted when nothing new should start. */
  readonly stopping: AbortSignal;
  readonly #feedMemory = newFeedMemory();
  #cycle = new AbortController();
  #running: Promise<AccountCycleReport> | null = null;
  #nextPollAt = 0;
  /** A sync was asked for since the last one began. One that was running already may have missed the reason, so another follows it. */
  #syncAgain = false;
  /** Syncs are numbered from 1. */
  #begun = 0;
  #succeededSync = 0;
  #takenOver: Promise<void> | null = null;
  readonly #drafts: DraftWorker;
  readonly #attachments: AttachmentWorker;
  readonly #actions: ActionWorker;
  readonly #notices: NoticeSearch;

  constructor(context: WorkerContext, account: AccountConfig) {
    this.#context = context;
    this.#account = account;
    this.owner = { id: account.id, generation: account.generation };
    this.#parser = createContentParser({ timeoutMs: context.timings.parseMs });
    this.#signal = AbortSignal.any([this.#disposed.signal, context.vitals.abort]);
    this.stopping = AbortSignal.any([this.#disposed.signal, context.vitals.stop]);
    this.#drafts = new DraftWorker(context, account);
    this.#attachments = new AttachmentWorker(context, account);
    this.#actions = new ActionWorker(context, account, () => this.#running !== null);
    this.#notices = new NoticeSearch(context.db, context.writer, this.owner, () => context.clock.now().getTime());
  }

  /** When the next cycle is due, or null when only the user can make the account work again. */
  dueAt(): number | null {
    const status = getStatus(this.#context.db, this.owner.id);
    if (needsUser(status.state)) return null;
    const now = this.#context.clock.now().getTime();
    return status.nextAttemptAt === null ? dueTime(this.#nextPollAt, now, now + this.#account.pollSeconds * 1000) : dueTime(status.nextAttemptAt, now);
  }

  /** Whether a sync has to wait for the user, a backoff or the server. */
  isHeldBack(now: number): boolean {
    const { state, nextAttemptAt } = getStatus(this.#context.db, this.owner.id);
    return needsUser(state) || (nextAttemptAt !== null && dueTime(nextAttemptAt, now) > now);
  }

  /** The report of an account whose server asked to wait and is not to be reached before that time, or null. */
  heldBack(): AccountCycleReport | null {
    const { errorCode, retryAfterUntil } = getStatus(this.#context.db, this.owner.id);
    const now = this.#context.clock.now().getTime();
    if (!retryAfterUntil || dueTime(retryAfterUntil, now) <= now) return null;
    return { accountId: this.owner.id, ok: false, errorCode: (errorCode ?? 'rate_limited') as ErrorCode, stored: 0 };
  }

  /** Syncs until caught up. A call during a running sync joins it, so cycles of one account never overlap. `act` waits for the end with what depends on where mail is. */
  sync(): Promise<AccountCycleReport> {
    return this.#running ??= this.#sync().finally(() => { this.#running = null; this.onFollowup('act'); });
  }

  async triage(): Promise<void> {
    const { triage, runner } = this.#context;
    await this.#takeOver();
    await triagePending({
      store: triage, runner,
      checkpoint: async (name) => { await this.#reach(name); if (name === 'triage.after_commit') for (const work of ['write', 'act', 'search', 'notify'] as const) this.onFollowup(work); },
    }, this.owner, this.#signal, this.stopping);
  }

  /** Completes the drafts that wait for their text or for attachments of their original, and queues the saves they asked for. */
  async write(): Promise<void> {
    await this.#drafts.write(this.#signal, this.stopping);
    await this.#attachments.run(this.#signal, this.stopping);
    if (await this.#drafts.save(this.#signal)) this.onFollowup('act');
  }

  /** Carries out the operations that wait. What they changed is seen by the next sync, which is due at once. */
  async act(): Promise<void> {
    if (await this.#actions.run(this.#signal, this.stopping)) {
      this.#askForSync();
      this.onFollowup('sync');
    }
    this.onFollowup('search');
  }

  #askForSync(): void { this.#nextPollAt = 0; this.#syncAgain = true; }

  /** Makes the next sync due now, whatever the poll interval. A backoff stays. The answer tells whether a sync that began afterwards has succeeded. */
  requestSync(): () => boolean {
    this.#askForSync();
    this.onFollowup('sync');
    const before = this.#begun;
    return () => this.#succeededSync > before;
  }

  /** Asks the model of this account, under its rules, limits and pauses. */
  ask<T>(question: Question<T>): Promise<RunResult<T>> { return this.#context.runner.ask(this.owner, question, this.#signal); }

  /** When time alone, without a change in the database, gives `write`, `act` or `searchNotices` something to do, or null. */
  nextDue(work: 'write' | 'act' | 'search'): number | null {
    if (work !== 'write') return { act: this.#actions, search: this.#notices }[work].nextDue();
    const due = Math.min(this.#drafts.nextDue() ?? Infinity, this.#attachments.nextDue() ?? Infinity);
    return due === Infinity ? null : due;
  }

  /** Looks for events that the user should hear about. */
  async searchNotices(): Promise<void> {
    if (!this.stopping.aborted && await this.#notices.run()) this.onFollowup('notify');
  }

  /** Delivers what is due through one channel. `stop` ends it before the next one. */
  async notify(channelId: string, stop: AbortSignal = this.stopping): Promise<void> {
    await this.#takeOver();
    await this.#context.channels.deliver(this.owner, channelId, this.#signal, stop);
  }

  /** Delivers through all channels side by side. A failure of one does not end the others. */
  async notifyAll(): Promise<void> {
    const results = await Promise.allSettled(this.#context.channels.enabled().map((id) => this.notify(id)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  /** After a wake from sleep: open connections are dead. */
  async wake(): Promise<void> {
    const { db, writer, clock } = this.#context;
    this.#askForSync();
    this.#cycle.abort();
    await writer.run(this.owner, () => setStatus(db, this.owner.id, statusAfterWake(getStatus(db, this.owner.id), clock.now().getTime())));
  }

  async dispose(): Promise<void> {
    this.#disposed.abort();
    await this.#parser.close();
  }

  /**
   * Recovers what the worker of an earlier generation had claimed. That worker can neither finish nor claim
   * anything any more, and this one claims nothing before, so once is enough and hits no work of its own.
   */
  async #takeOver(): Promise<void> {
    if (this.stopping.aborted) return;
    const { db, writer } = this.#context;
    await (this.#takenOver ??= writer.run(this.owner, () => {
      recoverJobs(db, this.owner.id);
      recoverNotifications(db, this.owner.id);
    }).catch((error: unknown) => { this.#takenOver = null; throw error; }));
  }

  /** The account was changed or removed. Whatever this worker still does could not be stored. */
  #retire(): ErrorCode {
    this.#disposed.abort();
    return 'conflict';
  }

  #reach(name: EngineCheckpoint): Promise<void> { return this.#context.reach(name, this.owner.id); }

  async #sync(): Promise<AccountCycleReport> {
    const { clock, db, logger, vitals } = this.#context;
    const accountId = this.owner.id;
    const report = (errorCode: ErrorCode | null): AccountCycleReport => ({ accountId, ok: errorCode === null, errorCode, stored: progress.stored });
    const progress = { stored: 0, committed: false };
    const { state } = getStatus(db, accountId);
    if (needsUser(state)) return report(state as ErrorCode);

    this.#syncAgain = false;
    const number = this.#begun += 1;
    const started = clock.now().getTime();
    const measured = performance.now();
    this.#cycle = new AbortController();
    const signal = AbortSignal.any([this.#cycle.signal, this.#signal]);
    try {
      const account = this.#account;
      const runCycle = account.provider === 'imap' ? await this.#imapCycles(account, signal) : this.#feedCycles(account, progress, signal);
      // A feed may never end. What is left waits for the next run, so that triage and deliveries get their turn.
      const until = account.provider === 'imap' ? Infinity : started + LIMITS.feedRunMaxMs;
      for (let more = true; more && !this.stopping.aborted && clock.now().getTime() < until;) {
        signal.throwIfAborted();
        const result = await runCycle();
        progress.stored += result.stored;
        more = result.more;
        if (!more) await this.#succeeded();
      }
      this.#succeededSync = number;
      this.#nextPollAt = this.#syncAgain ? 0 : started + this.#account.pollSeconds * 1000;
      if (progress.stored > 0) logger.log('info', 'sync.stored', { accountId, count: progress.stored, durationMs: Math.round(performance.now() - measured) });
      return report(null);
    } catch (error) {
      vitals.assertAlive();
      // Cut off by a stop, a wake or a changed account: this says nothing about the server.
      if (signal.aborted) return report(this.#disposed.signal.aborted ? 'conflict' : 'network_error');
      if (error instanceof StaleAccountError) return report(this.#retire());
      if (!(error instanceof MailtrixError)) logger.log('error', 'sync.unexpected_error', { accountId, code: error instanceof Error ? error.name : 'unknown' });
      // Stored already, and perhaps settled by another process since. Storing it again would undo that.
      if (error instanceof RecordedLoginFailure) { this.onFollowup('notify'); return report(error.code); }
      const failure = error instanceof MailtrixError ? error : new MailtrixError('protocol_error');
      return report(await this.#failed(failure, progress.committed));
    }
  }

  async #imapCycles(account: ImapAccountConfig, signal: AbortSignal): Promise<() => Promise<CycleResult>> {
    const { mail, provider, credentials, timings } = this.#context;
    const credential = await credentials.get(account.credentialRef);
    const deps = { store: mail, ...this.#syncDeps() };
    return () => runSyncCycle(deps, provider, account, credential, { signal, stop: this.stopping, deadlineMs: timings.cycleMs });
  }

  #feedCycles(account: OAuthAccountConfig, progress: { stored: number; committed: boolean }, signal: AbortSignal): () => Promise<CycleResult> {
    const { db, writer, feeds, tokens, timings } = this.#context;
    const { adapter, prefix, newestFirst } = feeds[account.provider];
    const deps = { store: new FeedStorage(db, writer, prefix), newestFirst, refusesAccount, ...this.#syncDeps() };
    const access = tokens.forAccount(this.owner);
    return async () => {
      const cycle = { stored: 0, committed: false };
      try {
        return await runFeedCycle(deps, (ends) => adapter.connect(account, access, ends), account, this.#feedMemory, cycle, { signal, stop: this.stopping, deadlineMs: timings.cycleMs });
      } catch (error) {
        progress.stored += cycle.stored;
        progress.committed = cycle.committed;
        throw error;
      }
    };
  }

  #syncDeps() {
    return {
      now: () => this.#context.clock.now(), ...createMessageReader(this.#parser, this.#context.analyzer),
      checkpoint: async (name: SyncCheckpoint) => { await this.#reach(name); if (name === 'sync.after_commit') this.onFollowup('triage'); },
    };
  }

  #succeeded(): Promise<void> {
    const { writer, db, clock } = this.#context;
    return writer.run(this.owner, () => setStatus(db, this.owner.id, statusAfterSuccess(clock.now().getTime())));
  }

  async #failed(failure: MailtrixError, committed: boolean): Promise<ErrorCode> {
    const { writer, db, clock, random, logger, vitals } = this.#context;
    const { id: accountId } = this.owner;
    try {
      const state = await writer.run(this.owner, () => {
        const now = clock.now().getTime();
        const status = statusAfterFailure(getStatus(db, accountId), {
          code: failure.code, uncodedLoginRefusal: failure instanceof UncodedLoginRefusal, retryAfterMs: failure.retryAfterMs, committed,
        }, now, random());
        setStatus(db, accountId, status);
        if (needsUser(status.state)) insertAccountNotices(db, this.owner, now);
        return status.state;
      });
      logger.log('warn', 'sync.failed', { accountId, code: failure.code, state });
      this.onFollowup('notify');
      return failure.code;
    } catch (error) {
      vitals.assertAlive();
      if (error instanceof StaleAccountError) return this.#retire();
      throw error;
    }
  }
}
