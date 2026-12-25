import type { Clock, Logger } from '../domain/ports.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountWorker, Followup } from './account-worker.ts';
import type { Vitals } from './vitals.ts';

export interface SchedulerDeps {
  clock: Clock; logger: Logger; vitals: Vitals; reloadMs: number;
  /** Brings the workers in line with the stored accounts. Synchronous, so that a tick takes no time. */
  reload: () => AccountWorker[];
  /** When the next notification of the account is due, or null. */
  nextNotification: (accountId: string) => number | null;
  /** Keeps a background task, so that stopping can wait for it. */
  track: (task: Promise<void>) => void;
}

/** A wish to run something. Asking again before it starts changes nothing. */
class Bell {
  #ringing = false;
  #wake: (() => void) | null = null;
  ring(): void { this.#ringing = true; this.#wake?.(); }
  /** Until it rings, `ms` pass on the clock (null: no limit) or the signal aborts. */
  async wait(clock: Clock, ms: number | null, signal: AbortSignal): Promise<void> {
    if (!this.#ringing && !signal.aborted) {
      const done = new AbortController();
      const rung = new Promise<void>((resolve) => { this.#wake = resolve; });
      const aborted = new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true, signal: done.signal }); });
      const slept = ms === null ? [] : [clock.sleep(Math.max(0, ms), done.signal).catch(() => {})];
      await Promise.race([rung, aborted, ...slept]);
      this.#wake = null;
      done.abort();
    }
    this.#ringing = false;
  }
}

/**
 * Three loops per account: sync, triage and notifications. A slow model therefore delays neither the
 * mailbox nor another account. One supervisor watches for changed accounts and for a wake from sleep.
 */
export function startScheduler(deps: SchedulerDeps): void {
  const bells = new WeakMap<AccountWorker, Record<Followup | 'sync', Bell>>();

  const begin = (worker: AccountWorker) => {
    const bell = { sync: new Bell(), triage: new Bell(), notify: new Bell() };
    bells.set(worker, bell);
    worker.onFollowup = (work) => bell[work].ring();
    const now = () => deps.clock.now().getTime();
    const loop = (name: string, body: () => Promise<void>) => deps.track(runLoop(deps, worker, name, body));

    loop('sync', async () => {
      const due = worker.dueAt();
      if (due === null || due > now()) { await bell.sync.wait(deps.clock, due === null ? null : due - now(), worker.stopping); return; }
      await worker.sync();
    });
    // Both start with work that an earlier process left behind.
    loop('triage', async () => { await worker.triage(); await bell.triage.wait(deps.clock, null, worker.stopping); });
    loop('notify', async () => {
      await worker.notify();
      const due = deps.nextNotification(worker.owner.id);
      await bell.notify.wait(deps.clock, due === null ? null : due - now(), worker.stopping);
    });
  };

  const wake = async (worker: AccountWorker) => {
    try {
      await worker.wake();
    } catch (error) {
      // The account keeps its backoff, which ends by itself.
      if (!worker.stopping.aborted) logFailure(deps.logger, 'wake', error, worker.owner.id);
    }
    bells.get(worker)?.sync.ring();
  };

  const supervise = async () => {
    let expected = Infinity;
    while (!deps.vitals.stop.aborted) {
      const woke = deps.clock.now().getTime() - expected > LIMITS.wakeGapMs;
      if (woke) deps.logger.log('info', 'daemon.woke');
      try {
        for (const worker of deps.reload()) {
          if (!bells.has(worker)) begin(worker);
          else if (woke) deps.track(wake(worker));
        }
      } catch (error) {
        logFailure(deps.logger, 'supervisor', error);
      }
      expected = deps.clock.now().getTime() + deps.reloadMs;
      await deps.clock.sleep(deps.reloadMs, deps.vitals.stop).catch(() => {});
    }
  };
  deps.track(supervise());
}

/** Repeats `body` until the worker stops. An unexpected failure pauses only this loop. */
async function runLoop({ clock, logger, vitals, reloadMs }: SchedulerDeps, worker: AccountWorker, name: string, body: () => Promise<void>): Promise<void> {
  while (!worker.stopping.aborted) {
    try {
      await body();
    } catch (error) {
      if (vitals.cause || worker.stopping.aborted) return;
      logFailure(logger, name, error, worker.owner.id);
      await clock.sleep(reloadMs, worker.stopping).catch(() => {});
    }
  }
}

function logFailure(logger: Logger, name: string, error: unknown, accountId?: string): void {
  logger.log('error', `${name}.loop_failed`, { code: error instanceof MailtrixError ? error.code : error instanceof Error ? error.name : 'unknown', ...(accountId ? { accountId } : {}) });
}
