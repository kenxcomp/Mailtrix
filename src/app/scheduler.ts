import type { Clock, Logger } from '../domain/ports.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountWorker, Followup } from './account-worker.ts';
import { Bell } from './bell.ts';
import type { ChatBots } from './chat-worker.ts';
import type { ChannelDelivery } from './channel-worker.ts';
import type { ReportDelivery } from './report-worker.ts';
import type { ScheduleWorker } from './schedule-worker.ts';
import type { Vitals } from './vitals.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The computer can come into another zone at any time, which moves the times of schedules without a zone of their own. */
const ZONE_CHECK_MS = 60_000;

export interface SchedulerDeps {
  clock: Clock; logger: Logger; vitals: Vitals; reloadMs: number;
  /** Brings the workers in line with the stored accounts. Synchronous, so that a tick takes no time. */
  reload: () => AccountWorker[];
  channels: ChannelDelivery;
  schedules: Pick<ScheduleWorker, 'workOff' | 'nextDue' | 'progress' | 'onReport'>;
  reports: ReportDelivery;
  chats: ChatBots;
  /** Whether anything was stored since the last call, by this process or another. */
  changed: () => boolean;
  /** Looks for a change of the user's instructions that is not in their history. */
  recordInstructions: () => Promise<void>;
  /** Housekeeping. The start of the engine already did it once. */
  daily: () => Promise<void>;
  /** Keeps a background task, so that stopping can wait for it. */
  track: (task: Promise<void>) => void;
}

/** The loops of the enabled channels. A channel stays listed until its loop has ended, so it never has two. */
type ChannelLoops = Map<string, { bell: Bell; gone: AbortController }>;
/** What runs for one worker. */
interface Loops {
  bells: Record<Exclude<Followup, 'notify'>, Bell>;
  /** The sync loop waits without a limit, because only the user could make the account work again. */
  parked: boolean;
  channels: ChannelLoops;
}

/**
 * Loops per account: one each for sync, triage, drafts, operations and the search for notices, and one for each channel.
 * A slow model, change or webhook therefore delays neither the mailbox nor another account. Schedules have a loop of their own, and their reports one for each channel. One supervisor has the only fixed timer. It watches for changed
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
      deps.schedules.progress();
      if (work !== 'notify') bells[work].ring();
      else ringAll(loops.channels);
    };
    const loop = (name: string, body: () => Promise<void>) => deps.track(runLoop(deps, name, worker.stopping, body, worker.owner.id));

    loop('sync', async () => {
      const due = worker.dueAt();
      if (due !== null && due <= now()) { await worker.sync(); return; }
      loops.parked = due === null;
      await bells.sync.wait(deps.clock, due === null ? null : due - now(), worker.stopping);
      loops.parked = false;
    });
    // As the loops of the channels, it starts with work that an earlier process left behind.
    loop('triage', async () => { await worker.triage(); await bells.triage.wait(deps.clock, null, worker.stopping); });
    // The next three sleep until something is due. Commands and the MCP server leave work in the database without a word, and the supervisor rings when it has changed.
    const loopWhenDue = (name: string, work: 'write' | 'act' | 'search', run: () => Promise<void>) => loop(name, async () => {
      await run();
      const due = worker.nextDue(work);
      await bells[work].wait(deps.clock, due === null ? null : due - now(), worker.stopping);
    });
    loopWhenDue('drafts', 'write', () => worker.write());
    loopWhenDue('actions', 'act', () => worker.act());
    loopWhenDue('notices', 'search', () => worker.searchNotices());
  };

  const ringAll = (loops: ChannelLoops) => { for (const { bell } of loops.values()) bell.ring(); };
  /** Brings the loops of one owner in line with the enabled channels. Each delivers what is due and sleeps until the next. */
  const attach = (name: string, loops: ChannelLoops, enabled: readonly string[], ends: AbortSignal, deliver: (id: string, stop: AbortSignal) => Promise<void>, nextDue: (id: string) => number | null, accountId?: string) => {
    for (const [id, { gone }] of loops) if (!enabled.includes(id)) gone.abort();
    for (const id of enabled) {
      if (loops.has(id)) continue;
      const bell = new Bell();
      const gone = new AbortController();
      const stop = AbortSignal.any([ends, gone.signal]);
      loops.set(id, { bell, gone });
      deps.track(runLoop(deps, name, stop, async () => {
        await deliver(id, stop);
        const due = nextDue(id);
        await bell.wait(deps.clock, due === null ? null : due - now(), stop);
      }, accountId).finally(() => loops.delete(id)));
    }
  };
  const reports: ChannelLoops = new Map();
  deps.schedules.onReport = () => { ringAll(reports); };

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

  deps.chats.onWork = () => { for (const worker of deps.reload()) for (const work of ['write', 'act'] as const) running.get(worker)?.bells[work].ring(); };

  const scheduled = new Bell();
  const wait = (): number | null => {
    const due = deps.schedules.nextDue();
    return due === null ? null : Math.min(due - now(), ZONE_CHECK_MS);
  };

  const supervise = async () => {
    let expected = now();
    /** Kept until every worker was told, so that a tick that fails loses nothing. */
    let news = false;
    let daily = now() + DAY_MS;
    while (!deps.vitals.stop.aborted) {
      const gap = now() - expected;
      const woke = gap > LIMITS.wakeGapMs;
      if (woke) deps.logger.log('info', 'daemon.woke');
      // The timers of the loops stood still while the computer slept, and do not notice when the clock is set.
      if (Math.abs(gap) > deps.reloadMs) news = true;
      try {
        const workers = deps.reload();
        const enabled = deps.channels.enabled();
        deps.chats.reload();
        if (woke) deps.chats.wake();
        if (deps.changed()) news = true;
        for (const worker of workers) {
          // A new one looks by itself when it starts.
          if (!running.has(worker)) begin(worker);
          else {
            if (woke) deps.track(wake(worker)); else unpark(worker);
            if (news) for (const work of ['write', 'act', 'search'] as const) running.get(worker)!.bells[work].ring();
          }
          const { id } = worker.owner;
          attach('notify', running.get(worker)!.channels, enabled, worker.stopping, (channel, stop) => worker.notify(channel, stop), (channel) => deps.channels.nextDue(id, channel), id);
        }
        attach('report', reports, enabled, deps.vitals.stop, (channel, stop) => deps.reports.deliver(channel, stop), (channel) => deps.reports.nextDue(channel));
        if (news) { scheduled.ring(); ringAll(reports); deps.schedules.progress(); }
        news = false;
        deps.track(deps.recordInstructions().catch((error: unknown) => { if (!deps.vitals.stop.aborted) logFailure(deps.logger, 'instructions', error); }));
        if (now() >= daily) {
          daily = now() + DAY_MS;
          deps.track(deps.daily().catch((error: unknown) => { if (!deps.vitals.stop.aborted) logFailure(deps.logger, 'daily', error); }));
        }
      } catch (error) {
        logFailure(deps.logger, 'supervisor', error);
      }
      expected = now() + deps.reloadMs;
      await deps.clock.sleep(deps.reloadMs, deps.vitals.stop).catch(() => {});
    }
  };
  deps.track(supervise());
  // Tied to no account, so that a broken one does not stop it.
  deps.track(runLoop(deps, 'schedules', deps.vitals.stop, async () => {
    await scheduled.wait(deps.clock, wait(), deps.vitals.stop);
    if (!deps.vitals.stop.aborted) await deps.schedules.workOff();
  }));
}

/** Repeats `body` until `stop`. An unexpected failure pauses only this loop. */
async function runLoop({ clock, logger, vitals, reloadMs }: SchedulerDeps, name: string, stop: AbortSignal, body: () => Promise<void>, accountId?: string): Promise<void> {
  while (!stop.aborted) {
    try {
      await body();
    } catch (error) {
      if (vitals.cause || stop.aborted) return;
      logFailure(logger, name, error, accountId);
      await clock.sleep(reloadMs, stop).catch(() => {});
    }
  }
}

function logFailure(logger: Logger, name: string, error: unknown, accountId?: string): void {
  logger.log('error', `${name}.loop_failed`, { code: error instanceof MailtrixError ? error.code : error instanceof Error ? error.name : 'unknown', ...(accountId ? { accountId } : {}) });
}
