import type { Clock, Logger } from '../domain/ports.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountWorker, Followup } from './account-worker.ts';
import type { ChannelDelivery } from './channel-worker.ts';
import type { Vitals } from './vitals.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long work that only the time makes due may go unnoticed: a claim that ran out, the end of a pause between notices or of a hold. */
const LOOK_ANYWAY_MS = 60 * 1000;

export interface SchedulerDeps {
  clock: Clock; logger: Logger; vitals: Vitals; reloadMs: number;
  /** Brings the workers in line with the stored accounts. Synchronous, so that a tick takes no time. */
  reload: () => AccountWorker[];
  channels: ChannelDelivery;
  /** Whether anything was stored since the last call, by this process or another. */
  changed: () => boolean;
  /** Housekeeping. The start of the engine already did it once. */
  daily: () => Promise<void>;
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
  bells: Record<Exclude<Followup, 'notify'>, Bell>;
  /** The sync loop waits without a limit, because only the user could make the account work again. */
  parked: boolean;
  channels: Map<string, { bell: Bell; gone: AbortController }>;
}

/**
 * Loops per account: one each for sync, triage, drafts, operations and the search for notices, and one for each channel.
 * A slow model, change or webhook therefore delays neither the mailbox nor another account. One supervisor has the only fixed timer. It watches for changed
 * accounts and channels, for work that another process has stored, and for a wake from sleep.
 */
export function startScheduler(deps: SchedulerDeps): void {
  const running = new WeakMap<AccountWorker, Loops>();
  const now = () => deps.clock.now().getTime();

  const begin = (worker: AccountWorker) => {
    const bells = { sync: new Bell(), triage: new Bell(), write: new Bell(), act: new Bell(), search: new Bell() };
    const loops: Loops = { bells, parked: false, channels: new Map() };
    running.set(worker, loops);
    worker.onFollowup = (work) => {
      if (work !== 'notify') bells[work].ring();
      else for (const { bell } of loops.channels.values()) bell.ring();
    };
    const loop = (name: string, body: () => Promise<void>) => deps.track(runLoop(deps, worker, name, worker.stopping, body));

    loop('sync', async () => {
      const due = worker.dueAt();
      if (due !== null && due <= now()) { await worker.sync(); return; }
      loops.parked = due === null;
      await bells.sync.wait(deps.clock, due === null ? null : due - now(), worker.stopping);
      loops.parked = false;
    });
    // As the loops of the channels, it starts with work that an earlier process left behind.
    loop('triage', async () => { await worker.triage(); await bells.triage.wait(deps.clock, null, worker.stopping); });
    // The next three have no timer of their own. Commands and the MCP server leave work in the database without a word, and the supervisor rings when it has changed.
    loop('drafts', async () => { await worker.write(); await bells.write.wait(deps.clock, null, worker.stopping); });
    loop('actions', async () => {
      await worker.act();
      const due = worker.nextOperationAt();
      await bells.act.wait(deps.clock, due === null ? null : due - now(), worker.stopping);
    });
    loop('notices', async () => { await worker.searchNotices(); await bells.search.wait(deps.clock, null, worker.stopping); });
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
    const { parked, bells } = running.get(worker)!;
    if (parked && worker.dueAt() !== null) bells.sync.ring();
  };

  const wake = async (worker: AccountWorker) => {
    try {
      await worker.wake();
    } catch (error) {
      // The account keeps its backoff, which ends by itself.
      if (!worker.stopping.aborted) logFailure(deps.logger, 'wake', error, worker.owner.id);
    }
    running.get(worker)?.bells.sync.ring();
  };

  const supervise = async () => {
    let expected = Infinity;
    /** Kept until every worker was told, so that a tick that fails loses nothing. */
    let news = false;
    let toldAt = now();
    let daily = deps.clock.now().getTime() + DAY_MS;
    while (!deps.vitals.stop.aborted) {
      const woke = deps.clock.now().getTime() - expected > LIMITS.wakeGapMs;
      if (woke) deps.logger.log('info', 'daemon.woke');
      try {
        const workers = deps.reload();
        const enabled = deps.channels.enabled();
        // Either way, because the clock may have been set back.
        if (deps.changed() || Math.abs(now() - toldAt) >= LOOK_ANYWAY_MS) news = true;
        for (const worker of workers) {
          // A new one looks by itself when it starts.
          if (!running.has(worker)) begin(worker);
          else {
            if (woke) deps.track(wake(worker)); else unpark(worker);
            if (news) for (const work of ['write', 'act', 'search'] as const) running.get(worker)!.bells[work].ring();
          }
          attach(worker, enabled);
        }
        if (news) { news = false; toldAt = now(); }
        if (now() >= daily) {
          daily = now() + DAY_MS;
          deps.track(deps.daily().catch((error: unknown) => { if (!deps.vitals.stop.aborted) logFailure(deps.logger, 'daily', error); }));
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
