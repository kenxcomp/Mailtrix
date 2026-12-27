import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { RUN_REASON_STATES, type RunReason, type RunState, type RunTrigger, type ScheduleKind } from '../domain/contracts/hub-names.ts';
import type { ScheduleOptions } from '../domain/contracts/hub-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { writeAudit } from './audit.ts';
import type { ScheduleDefinition, StoredSchedule } from './schedules.ts';

export interface StoredRun {
  id: number; scheduleId: string; trigger: RunTrigger; state: RunState; reason: RunReason | null;
  /** Null for a run by hand. */
  slot: number | null;
  missed: number; attempts: number; createdAt: number; finishedAt: number | null;
  /** The schedule as it was when the run was made. */
  definition: ScheduleDefinition;
}
/** `claim` proves that this process still works on it. `windowStart`: since when it shows mail of an account that the schedule has not read yet. */
export interface ClaimedRun extends StoredRun { claim: string; windowStart: number }

/** The claim ran out or was taken back. Nothing of this run can be stored any more. */
export class LostRunError extends MailtrixError {
  constructor() { super('conflict', 'the run of the schedule was taken back'); }
}

const OPEN = "state IN ('pending','running')";
const HELD = "id = ? AND state = 'running' AND claim = ? AND claimed_until > ?";

/** Null if the slot has a row already: it never starts again. */
export function insertSlotRun(db: DatabaseSync, schedule: StoredSchedule, due: { slot: number; trigger: 'cron' | 'catch_up'; missed: number; isMissed: boolean }, now: number): number | null {
  if (db.prepare('SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND slot = ?').get(schedule.id, due.slot)) return null;
  const id = Number(db.prepare(`INSERT INTO schedule_runs (schedule_id, slot, trigger, state, reason, missed, schedule_json, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(schedule.id, due.slot, due.trigger, due.isMissed ? 'skipped' : 'pending', due.isMissed ? 'missed' : null, due.missed, toJson(schedule), now, due.isMissed ? now : null).lastInsertRowid);
  if (due.isMissed) auditEnd(db, { id, scheduleId: schedule.id }, 'skipped', 'missed', 0, now);
  return id;
}

/** A run by hand. One that still waits or works is returned instead of a second one. */
export function queueRun(db: DatabaseSync, schedule: StoredSchedule, now: number): number {
  const open = db.prepare(`SELECT id FROM schedule_runs WHERE schedule_id = ? AND trigger = 'manual' AND ${OPEN}`).get(schedule.id);
  if (open) return Number(open['id']);
  return Number(db.prepare("INSERT INTO schedule_runs (schedule_id, trigger, state, schedule_json, created_at) VALUES (?, 'manual', 'pending', ?, ?)").run(schedule.id, toJson(schedule), now).lastInsertRowid);
}

/** The runs that wait, in the order in which they are worked off: by slot, then those by hand. */
export function waitingRuns(db: DatabaseSync): StoredRun[] {
  return db.prepare("SELECT * FROM schedule_runs WHERE state = 'pending' ORDER BY slot IS NULL, slot, id").all().map(toRun);
}

/** Whether `takeRun` would find anything. */
export function hasWork(db: DatabaseSync, now: number): boolean {
  return db.prepare("SELECT 1 FROM schedule_runs WHERE state = 'pending' OR (state = 'running' AND claimed_until <= ?) LIMIT 1").get(now) !== undefined;
}

/** Takes the next one, or returns null. `windowStartOf` is asked once in the life of a run. */
export function takeRun(db: DatabaseSync, claim: string, windowStartOf: (run: StoredRun) => number, now: number): ClaimedRun | null {
  takeBack(db, now, now);
  const run = waitingRuns(db)[0];
  if (!run) return null;
  const stored = db.prepare("UPDATE schedule_runs SET state = 'running', attempts = attempts + 1, claim = ?, claimed_until = ?, window_start = coalesce(window_start, ?) WHERE id = ? RETURNING window_start")
    .get(claim, now + LIMITS.scheduleClaimMs, windowStartOf(run), run.id)!;
  return { ...run, state: 'running', attempts: run.attempts + 1, claim, windowStart: Number(stored['window_start']) };
}

/** Interrupted runs wait again and keep their sections. One that was interrupted too often has failed. Without `expiredAt` all of them, for the start of the engine. */
export function takeBack(db: DatabaseSync, now: number, expiredAt: number | null = null): void {
  const found = db.prepare(`SELECT * FROM schedule_runs WHERE state = 'running' ${expiredAt === null ? '' : 'AND claimed_until <= ?'}`).all(...(expiredAt === null ? [] : [expiredAt])).map(toRun);
  for (const run of found) {
    if (run.attempts >= LIMITS.scheduleMaxAttempts) endRun(db, run, 'repeated_crash', now);
    else db.prepare("UPDATE schedule_runs SET state = 'pending', claim = NULL, claimed_until = NULL WHERE id = ?").run(run.id);
  }
}

/** Throws `LostRunError` if the claim is gone. */
export function assertHeld(db: DatabaseSync, { id, claim }: ClaimedRun, now: number): void {
  if (!db.prepare(`SELECT 1 FROM schedule_runs WHERE ${HELD}`).get(id, claim, now)) throw new LostRunError();
}

/** Call with every step that is stored. */
export function renewRun(db: DatabaseSync, { id, claim }: ClaimedRun, now: number): void {
  if (db.prepare(`UPDATE schedule_runs SET claimed_until = ? WHERE ${HELD}`).run(now + LIMITS.scheduleClaimMs, id, claim, now).changes === 0) throw new LostRunError();
}

/** Gives a run back that this process cannot finish now. `uncounted` when it was stopped on purpose. */
export function releaseRun(db: DatabaseSync, { id, claim, attempts }: ClaimedRun, uncounted: boolean, now: number): void {
  const row = db.prepare("SELECT * FROM schedule_runs WHERE id = ? AND state = 'running' AND claim = ?").get(id, claim);
  if (!row) return;
  if (!uncounted && attempts >= LIMITS.scheduleMaxAttempts) endRun(db, toRun(row), 'repeated_crash', now);
  else db.prepare("UPDATE schedule_runs SET state = 'pending', claim = NULL, claimed_until = NULL, attempts = attempts - ? WHERE id = ?").run(uncounted ? 1 : 0, id);
}

/** `reason`: null for `done`, else it says the state. */
export function endRun(db: DatabaseSync, run: Pick<StoredRun, 'id' | 'scheduleId'>, reason: RunReason | null, now: number): void {
  const state = reason === null ? 'done' : RUN_REASON_STATES[reason];
  db.prepare('UPDATE schedule_runs SET state = ?, reason = ?, claim = NULL, claimed_until = NULL, finished_at = ? WHERE id = ?').run(state, reason, now, run.id);
  auditEnd(db, run, state, reason, Number(db.prepare('SELECT count(*) AS n FROM schedule_sections WHERE run_id = ?').get(run.id)!['n']), now);
}
function auditEnd(db: DatabaseSync, run: Pick<StoredRun, 'id' | 'scheduleId'>, state: RunState, reason: RunReason | null, sections: number, now: number): void {
  writeAudit(db, { at: now, actor: 'daemon', event: 'schedule.finished', detail: { schedule: run.scheduleId, run: run.id, state, reason, sections } });
}

/** The newest one of a schedule. */
export function lastRun(db: DatabaseSync, scheduleId: string): StoredRun | null {
  const row = db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT 1').get(scheduleId);
  return row ? toRun(row) : null;
}

/** By the time of the slot, because a slot can start again when its row is gone. The newest run of each schedule stays, and so does one with work left. */
export function deleteOldRuns(db: DatabaseSync, now: number): void {
  db.prepare(`DELETE FROM schedule_runs WHERE coalesce(slot, created_at) < ? AND NOT ${OPEN} AND EXISTS (SELECT 1 FROM schedule_runs n WHERE n.schedule_id = schedule_runs.schedule_id AND n.id > schedule_runs.id)
    AND NOT EXISTS (SELECT 1 FROM schedule_deliveries d WHERE d.run_id = schedule_runs.id AND d.state IN ('pending','sending'))`).run(now - LIMITS.scheduleKeepMs);
}

interface DefinitionJson { title: string; kind: ScheduleKind; prompt: string | null; cron: string; timezone: string | null; account_ids: string[] | null; channel_ids: string[]; options: ScheduleOptions }

function toJson({ title, kind, prompt, cron, timezone, accountIds, channelIds, options }: ScheduleDefinition): string {
  return JSON.stringify({ title, kind, prompt, cron, timezone, account_ids: accountIds, channel_ids: channelIds, options } satisfies DefinitionJson);
}

export function toRun(row: Record<string, SQLOutputValue>): StoredRun {
  const { account_ids: accountIds, channel_ids: channelIds, ...definition } = JSON.parse(String(row['schedule_json'])) as DefinitionJson;
  return {
    id: Number(row['id']), scheduleId: String(row['schedule_id']), trigger: row['trigger'] as RunTrigger, state: row['state'] as RunState, reason: row['reason'] as RunReason | null,
    slot: row['slot'] as number | null, missed: Number(row['missed']), attempts: Number(row['attempts']), createdAt: Number(row['created_at']), finishedAt: row['finished_at'] as number | null,
    definition: { ...definition, accountIds, channelIds },
  };
}
