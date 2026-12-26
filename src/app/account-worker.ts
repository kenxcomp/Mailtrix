import type { DatabaseSync } from 'node:sqlite';
import { createContentParser, type ContentParser } from '../content/parser.ts';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import type { Clock, CredentialStore, Logger, MailProviderAdapter, NotifierChannel, SecurityAnalyzer } from '../domain/ports.ts';
import type { AccountConfig, AccountCycleReport } from '../domain/types.ts';
import { deliverDue, type NotificationStore } from '../notify/dispatcher.ts';
import { UncodedLoginRefusal } from '../providers/imap/errors.ts';
import { clearFailure, getStatus, setStatus } from '../storage/accounts.ts';
import type { MailStore } from '../storage/mail-store.ts';
import { insertAccountNotice, recoverNotifications } from '../storage/notification-store.ts';
import { recoverJobs } from '../storage/triage-store.ts';
import { StaleAccountError, type Owner, type Writer } from '../storage/writer.ts';
import { needsUser, statusAfterFailure, statusAfterSuccess } from '../sync/backoff.ts';
import { runSyncCycle } from '../sync/cycle.ts';
import type { TriageStore } from '../triage/ports.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { triagePending } from '../triage/worker.ts';
import type { EngineCheckpoint } from './engine.ts';
import { createMessageReader } from './message-reader.ts';
import type { Vitals } from './vitals.ts';

/** Shared by all workers. Holds no queue, slot or connection, so accounts cannot wait for each other here. */
export interface WorkerContext {
  db: DatabaseSync; writer: Writer; mail: MailStore; triage: TriageStore; notifications: NotificationStore;
  provider: MailProviderAdapter; analyzer: SecurityAnalyzer; channel: NotifierChannel; credentials: CredentialStore;
  runner: LlmRunner; clock: Clock; logger: Logger; random: () => number; vitals: Vitals;
  timings: { parseMs: number; cycleMs: number; notifyMs: number };
  reach: (name: EngineCheckpoint, accountId: string) => Promise<void>;
}

/** Work a finished step asks for. */
export type Followup = 'triage' | 'notify';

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
  #cycle = new AbortController();
  #running: Promise<AccountCycleReport> | null = null;
  #nextPollAt = 0;
  #takenOver: Promise<void> | null = null;

  constructor(context: WorkerContext, account: AccountConfig) {
    this.#context = context;
    this.#account = account;
    this.owner = { id: account.id, generation: account.generation };
    this.#parser = createContentParser({ timeoutMs: context.timings.parseMs });
    this.#signal = AbortSignal.any([this.#disposed.signal, context.vitals.abort]);
    this.stopping = AbortSignal.any([this.#disposed.signal, context.vitals.stop]);
  }

  /** When the next cycle is due, or null when only the user can make the account work again. */
  dueAt(): number | null {
    const status = getStatus(this.#context.db, this.owner.id);
    if (needsUser(status.state)) return null;
    return status.nextAttemptAt ?? this.#nextPollAt;
  }

  /** Syncs until caught up. A call during a running sync joins it, so cycles of one account never overlap. */
  sync(): Promise<AccountCycleReport> {
    return this.#running ??= this.#sync().finally(() => { this.#running = null; });
  }

  async triage(): Promise<void> {
    const { triage, runner } = this.#context;
    await this.#takeOver();
    await triagePending({
      store: triage, runner,
      checkpoint: async (name) => { await this.#reach(name); if (name === 'triage.after_commit') this.onFollowup('notify'); },
    }, this.owner, this.#signal, this.stopping);
  }

  async notify(): Promise<void> {
    const { notifications, channel, timings } = this.#context;
    await this.#takeOver();
    await deliverDue({ store: notifications, channel, timeoutMs: timings.notifyMs, checkpoint: (name) => this.#reach(name) }, this.owner, this.#signal, this.stopping);
  }

  /** After a wake from sleep: open connections are dead, and a backoff caused by the sleep says nothing. */
  async wake(): Promise<void> {
    const { db, writer } = this.#context;
    this.#nextPollAt = 0;
    this.#cycle.abort();
    await writer.run(this.owner, () => {
      const { state, errorCode } = getStatus(db, this.owner.id);
      // Refused logins keep their pause: hurrying could lock the account.
      if ((state === 'backoff' || state === 'credential_unavailable') && errorCode !== 'auth_failed' && errorCode !== 'auth_temporarily_refused') clearFailure(db, this.owner.id);
    });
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
    const report = (errorCode: ErrorCode | null): AccountCycleReport => ({ accountId, ok: errorCode === null, errorCode, stored });
    let stored = 0;
    const { state } = getStatus(db, accountId);
    if (needsUser(state)) return report(state as ErrorCode);

    const started = clock.now().getTime();
    const measured = performance.now();
    this.#cycle = new AbortController();
    const signal = AbortSignal.any([this.#cycle.signal, this.#signal]);
    try {
      const credential = await this.#context.credentials.get(this.#account.credentialRef);
      for (let more = true; more && !this.stopping.aborted;) {
        signal.throwIfAborted();
        const result = await this.#runCycle(credential, signal);
        stored += result.stored;
        more = result.more;
        if (!more) await this.#succeeded();
      }
      this.#nextPollAt = started + this.#account.pollSeconds * 1000;
      if (stored > 0) logger.log('info', 'sync.stored', { accountId, count: stored, durationMs: Math.round(performance.now() - measured) });
      return report(null);
    } catch (error) {
      vitals.assertAlive();
      // Cut off by a stop, a wake or a changed account: this says nothing about the server.
      if (signal.aborted) return report(this.#disposed.signal.aborted ? 'conflict' : 'network_error');
      if (error instanceof StaleAccountError) return report(this.#retire());
      if (!(error instanceof MailtrixError)) logger.log('error', 'sync.unexpected_error', { accountId, code: error instanceof Error ? error.name : 'unknown' });
      const failure = error instanceof MailtrixError ? error : new MailtrixError('protocol_error');
      return report(await this.#failed(failure));
    }
  }

  #runCycle(credential: Awaited<ReturnType<CredentialStore['get']>>, signal: AbortSignal) {
    const { mail, clock, provider, analyzer, timings } = this.#context;
    const account = this.#account;
    if (account.provider !== 'imap') notImplemented(`${account.provider} sync`);
    return runSyncCycle({
      store: mail, now: () => clock.now(), ...createMessageReader(this.#parser, analyzer),
      checkpoint: async (name) => { await this.#reach(name); if (name === 'sync.after_commit') this.onFollowup('triage'); },
    }, provider, account, credential, { signal, stop: this.stopping, deadlineMs: timings.cycleMs });
  }

  #succeeded(): Promise<void> {
    const { writer, db, clock } = this.#context;
    return writer.run(this.owner, () => setStatus(db, this.owner.id, statusAfterSuccess(clock.now().getTime())));
  }

  async #failed(failure: MailtrixError): Promise<ErrorCode> {
    const { writer, db, clock, channel, random, logger, vitals } = this.#context;
    const { id: accountId } = this.owner;
    try {
      const state = await writer.run(this.owner, () => {
        const now = clock.now().getTime();
        const status = statusAfterFailure(getStatus(db, accountId), { code: failure.code, uncodedLoginRefusal: failure instanceof UncodedLoginRefusal }, now, random());
        setStatus(db, accountId, status);
        if (needsUser(status.state)) insertAccountNotice(db, this.owner, channel.id, now);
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
