import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock, LocalZone, Logger } from '../domain/ports.ts';
import { dueSlot, nextDueSlot } from '../schedule/catch-up.ts';
import { windowStart } from '../schedule/window.ts';
import { readCoverage } from '../storage/schedule-coverage.ts';
import { assertHeld, endRun, hasWork, insertSlotRun, LostRunError, releaseRun, renewRun, takeRun, waitingRuns, type ClaimedRun, type StoredRun } from '../storage/schedule-runs.ts';
import { insertSection, readSections } from '../storage/schedule-sections.ts';
import { listSchedules, moveCursor } from '../storage/schedules.ts';
import { StaleAccountError, type Writer } from '../storage/writer.ts';
import type { AccountWorker } from './account-worker.ts';
import { Bell } from './bell.ts';
import type { EngineCheckpoint } from './engine.ts';
import { lastSyncBefore, waitForFreshMail } from './fresh-mail.ts';
import { finishRun, includedAccounts, reportChannels } from './schedule-runs.ts';
import { composeSection } from './schedule-section.ts';
import type { Vitals } from './vitals.ts';

export interface ScheduleWorkerDeps {
  db: DatabaseSync; writer: Writer; clock: Clock; zone: LocalZone; logger: Logger; vitals: Vitals;
  /** One for each enabled account, in line with what is stored now. */
  workers: () => AccountWorker[];
  reach: (name: EngineCheckpoint, accountId: string, channelId: string | undefined, scheduleId: string) => Promise<void>;
}

/** Makes the reports of all schedules, one after the other. It belongs to no account, so a broken account does not stop it. */
export class ScheduleWorker {
  readonly #deps: ScheduleWorkerDeps;
  /** Rings when an account may have become ready. */
  readonly #progress = new Bell();
  /** A run ended, and there may be a report to deliver. */
  onReport: () => void = () => {};
  constructor(deps: ScheduleWorkerDeps) { this.#deps = deps; }

  progress(): void { this.#progress.ring(); }

  /** Makes a run of each time that has come. However long the computer slept, that is at most one for each schedule. */
  async tick(): Promise<void> {
    const { db, writer, zone } = this.#deps;
    const look = () => {
      const [here, now] = [zone(), this.#now()];
      return listSchedules(db).flatMap((schedule) => {
        const due = schedule.enabled ? dueSlot(schedule, here, now) : null;
        return due ? [{ schedule, due, now }] : [];
      });
    };
    // The write lock is taken only if there is something to store.
    if (look().length === 0) return;
    await writer.runShared(() => {
      for (const { schedule, due, now } of look()) {
        moveCursor(db, schedule.id, due.kind === 'cursor' ? due.cursorAt : due.slot);
        if (due.kind === 'slot') insertSlotRun(db, schedule, due, now);
      }
    });
  }

  /** When there is something to do if nothing else happens, or null. */
  nextDue(): number | null {
    const { db, zone } = this.#deps;
    const now = this.#now();
    if (hasWork(db, now)) return now;
    const here = zone();
    const due = listSchedules(db).flatMap((schedule) => (schedule.enabled ? nextDueSlot(schedule, here, now) ?? [] : []));
    return due.length === 0 ? null : Math.min(...due);
  }

  /** The accounts that a waiting run is about. */
  included(): Set<string> {
    const { db } = this.#deps;
    return new Set(waitingRuns(db).flatMap((run) => includedAccounts(db, run.definition, run).map(({ id }) => id)));
  }

  /** Works off every run that waits. With `syncedSince` it does not wait for fresh mail, because the accounts had their turn since then. */
  async workOff(syncedSince: number | null = null): Promise<void> {
    const { db, writer, vitals, zone } = this.#deps;
    await this.tick();
    while (!vitals.stop.aborted && hasWork(db, this.#now())) {
      const here = zone();
      const startOf = ({ definition, slot, createdAt }: StoredRun) => windowStart(definition.cron, definition.timezone ?? here, slot ?? createdAt);
      const run = await writer.runShared(() => takeRun(db, randomUUID(), startOf, this.#now()));
      if (run) await this.#carryOut(run, here, syncedSince);
      await this.tick();
    }
  }

  async #carryOut(run: ClaimedRun, here: string, syncedSince: number | null): Promise<void> {
    const { db, writer, vitals, logger } = this.#deps;
    try {
      if (await this.#work(run, run.definition.timezone ?? here, syncedSince)) return;
    } catch (error) {
      vitals.assertAlive();
      if (error instanceof LostRunError) { logger.log('warn', 'schedule.lost', { code: error.code }); return; }
      if (!vitals.stop.aborted) {
        await writer.runShared(() => { releaseRun(db, run, false, this.#now()); });
        throw error;
      }
    }
    // Stopped on purpose: the next start goes on where this one ended.
    await writer.runShared(() => { releaseRun(db, run, true, this.#now()); });
  }

  /** False if the engine stopped before the end. */
  async #work(run: ClaimedRun, zone: string, syncedSince: number | null): Promise<boolean> {
    const { db, writer, vitals, clock } = this.#deps;
    const reach = (name: EngineCheckpoint, accountId = '') => this.#deps.reach(name, accountId, undefined, run.scheduleId);
    await reach('schedule.claimed');
    const included = new Set(includedAccounts(db, run.definition, run).map(({ id }) => id));
    // A question that nobody would see the answer of is not asked.
    const reason = reportChannels(db, run.definition, run).length === 0 ? 'no_channel' : included.size === 0 ? 'no_account' : null;
    if (reason !== null) {
      await reach('schedule.before_commit');
      await writer.runShared(() => { assertHeld(db, run, this.#now()); endRun(db, run, reason, this.#now()); });
      await reach('schedule.after_commit');
      return true;
    }
    const workers = this.#deps.workers().filter(({ owner }) => included.has(owner.id)).sort((a, b) => (a.owner.id < b.owner.id ? -1 : 1));
    const freshSince = syncedSince ?? this.#now();
    if (syncedSince === null) {
      await waitForFreshMail({ db, clock, progress: this.#progress }, workers, vitals.stop);
      if (vitals.stop.aborted) return false;
      await writer.runShared(() => { renewRun(db, run, this.#now()); });
    }
    const done = new Set(readSections(db, run.id).map(({ accountId }) => accountId));
    for (const worker of workers) {
      if (vitals.stop.aborted) return false;
      if (done.has(worker.owner.id) || !(await this.#section(run, worker, zone, freshSince))) continue;
      await reach('schedule.section_done', worker.owner.id);
    }
    await reach('schedule.before_commit');
    await writer.runShared(() => { finishRun(db, run, this.#now()); });
    await reach('schedule.after_commit');
    this.onReport();
    return true;
  }

  /** Makes and stores the section of one account. False if the account was changed or removed meanwhile: it loses its section, and the run goes on. */
  async #section(run: ClaimedRun, worker: AccountWorker, zone: string, freshSince: number): Promise<boolean> {
    const { db, writer, vitals } = this.#deps;
    const accountId = worker.owner.id;
    const lastSync = lastSyncBefore(db, accountId, freshSince);
    try {
      const section = await composeSection(db, {
        definition: run.definition, accountId, zone, now: this.#now(), windowStart: run.windowStart,
        coverage: run.trigger === 'manual' ? null : readCoverage(db, run.scheduleId, accountId), ...(lastSync === undefined ? {} : { lastSync }),
      }, (question) => worker.ask(question), () => { assertHeld(db, run, this.#now()); });
      await writer.run(worker.owner, () => { renewRun(db, run, this.#now()); insertSection(db, run.id, section); });
      return true;
    } catch (error) {
      if (error instanceof StaleAccountError || (worker.stopping.aborted && !vitals.stop.aborted)) return false;
      throw error;
    }
  }

  #now(): number { return this.#deps.clock.now().getTime(); }
}
