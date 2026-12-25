import { notImplemented } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, Logger, NotifierChannel } from '../domain/ports.ts';
import type { AccountCycleReport, EngineTimings } from '../domain/types.ts';

/** Points where a test may simulate a crash or pause. Production never sets a hook. */
export type EngineCheckpoint =
  | 'sync.before_commit' | 'sync.after_commit' | 'sync.epoch_activated'
  | 'triage.started' | 'triage.before_commit' | 'triage.after_commit'
  | 'llm.before_authorize' | 'llm.after_authorize'
  | 'notify.claimed' | 'notify.delivered' | 'notify.suppressed';

export interface EngineDeps {
  home: string;
  clock: Clock;
  credentials: CredentialStore;
  notifier: NotifierChannel;
  http?: HttpTransport;
  logger?: Logger;
  timings?: EngineTimings;
  /** Backoff jitter in [0, 1). Defaults to Math.random. */
  random?: () => number;
  /**
   * If it throws, the engine is dead: the pending call rejects with that error, no later step runs and
   * nothing more is written, as if the process had been killed. Open a new engine on the same home to recover.
   */
  checkpoint?: (name: EngineCheckpoint, context: { accountId: string }) => void | Promise<void>;
}

export interface RunReport { accounts: AccountCycleReport[] }

export interface Engine {
  /**
   * One pass, then resolves: for every account that is due at `clock.now()`, sync until caught up, triage
   * every pending job, and deliver notifications that are due. Accounts run independently.
   * `force` ignores the poll interval and backoff, but never `auth_failed` or `credential_missing`.
   */
  runOnce(options?: { force?: boolean }): Promise<RunReport>;
  /** Starts the scheduler: a first cycle at once for each account, then by poll interval and backoff. */
  start(): Promise<void>;
  /** Stops new work, waits up to `shutdownMs`, destroys sessions, closes the database. Idempotent. */
  stop(): Promise<void>;
}

/** Opens and migrates the database, recovers interrupted work and cleans up credentials. Does not take the daemon lock. */
export async function createEngine(_deps: EngineDeps): Promise<Engine> { return notImplemented('createEngine'); }
