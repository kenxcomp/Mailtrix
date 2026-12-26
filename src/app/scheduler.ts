import type { Clock, Logger } from '../domain/ports.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountWorker } from './account-worker.ts';
import type { ChannelDelivery } from './channel-worker.ts';
import type { Vitals } from './vitals.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SchedulerDeps {
  clock: Clock; logger: Logger; vitals: Vitals; reloadMs: number;
  /** Brings the workers in line with the stored accounts. Synchronous, so that a tick takes no time. */
  reload: () => AccountWorker[];
  channels: ChannelDelivery;
  /** Housekeeping. The start of the engine already did it once. */
  daily: () => void;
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

/** What runs for one worker. A channel stays listed until its loop has ended, so it never has two. */
interface Loops {
  sync: Bell;
  /** The sync loop waits without a limit, because only the user could make the account work again. */
  parked: boolean;
  triage: Bell;
  channels: Map<string, { bell: Bell; gone: AbortController }>;
}

/**
 * Loops per account: one for sync, one for triage and one for each channel. A slow model or a hanging webhook therefore
 * delays neither the mailbox nor another account. One supervisor watches for changed accounts and channels and for a
 * wake from sleep.
 */
export function startScheduler(deps: SchedulerDeps): void {
  const running = new WeakMap<AccountWorker, Loops>();
  const now = () => deps.clock.now().getTime();

  const begin = (worker: AccountWorker) => {
    const loops: Loops = { sync: new Bell(), parked: false, triage: new Bell(), channels: new Map() };
    running.set(worker, loops);
    worker.onFollowup = (work) => {
      if (work === 'triage') loops.triage.ring();
      else for (const { bell } of loops.channels.values()) bell.ring();
    };
    const loop = (name: string, body: () => Promise<void>) => deps.track(runLoop(deps, worker, name, worker.stopping, body));

    loop('sync', async () => {
      const due = worker.dueAt();
      if (due !== null && due <= now()) { await worker.sync(); return; }
      loops.parked = due === null;
      await loops.sync.wait(deps.clock, due === null ? null : due - now(), worker.stopping);
      loops.parked = false;
    });
    // As the loops of the channels, it starts with work that an earlier process left behind.
    loop('triage', async () => { await worker.triage(); await loops.triage.wait(deps.clock, null, worker.stopping); });
  };

  /** Brings the loops of one worker in line with the enabled channels. */
  const attach = (worker: AccountWorker, enabled: readonly string[]) => {
    const { channels } = running.get(worker)!;
    for (const [id, { gone }] of channels) if (!enabled.includes(id)) gone.abort();
    for (const id of enabled) {
      if (channels.has(id)) continue;
      const bell = new Bell();
      const gone = new AbortController();
      const stop = AbortSignal.any([worker.stopping, gone.signal]);
      channels.set(id, { bell, gone });
      deps.track(runLoop(deps, worker, 'notify', stop, async () => {
        await worker.notify(id, stop);
        const due = deps.channels.nextDue(worker.owner.id, id);
        await bell.wait(deps.clock, due === null ? null : due - now(), stop);
      }).finally(() => channels.delete(id)));
    }
  };

  /** Another process may have repaired the login. That keeps the generation, so no new worker starts. */
  const unpark = (worker: AccountWorker) => {
    const { parked, sync } = running.get(worker)!;
    if (parked && worker.dueAt() !== null) sync.ring();
  };

  const wake = async (worker: AccountWorker) => {
    try {
      await worker.wake();
    } catch (error) {
      // The account keeps its backoff, which ends by itself.
      if (!worker.stopping.aborted) logFailure(deps.logger, 'wake', error, worker.owner.id);
    }
    running.get(worker)?.sync.ring();
  };

  const supervise = async () => {
    let expected = Infinity;
    let daily = deps.clock.now().getTime() + DAY_MS;
    while (!deps.vitals.stop.aborted) {
      const woke = deps.clock.now().getTime() - expected > LIMITS.wakeGapMs;
      if (woke) deps.logger.log('info', 'daemon.woke');
      try {
        const workers = deps.reload();
        const enabled = deps.channels.enabled();
        for (const worker of workers) {
          if (!running.has(worker)) begin(worker);
          else if (woke) deps.track(wake(worker));
          else unpark(worker);
          attach(worker, enabled);
        }
        if (deps.clock.now().getTime() >= daily) { daily = deps.clock.now().getTime() + DAY_MS; deps.daily(); }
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
async function runLoop({ clock, logger, vitals, reloadMs }: SchedulerDeps, worker: AccountWorker, name: string, stop: AbortSignal, body: () => Promise<void>): Promise<void> {
  while (!stop.aborted) {
    try {
      await body();
    } catch (error) {
      if (vitals.cause || stop.aborted) return;
      logFailure(logger, name, error, worker.owner.id);
      await clock.sleep(reloadMs, stop).catch(() => {});
    }
  }
}

function logFailure(logger: Logger, name: string, error: unknown, accountId?: string): void {
  logger.log('error', `${name}.loop_failed`, { code: error instanceof MailtrixError ? error.code : error instanceof Error ? error.name : 'unknown', ...(accountId ? { accountId } : {}) });
}
