import type { DatabaseSync } from 'node:sqlite';
import { instructionsInForce } from '../../app/instruction-state.ts';
import { includedAccounts, reportChannels } from '../../app/schedule-runs.ts';
import { neededFiles } from '../../storage/attachment-cleanup.ts';
import { isStored, storeSize } from '../../storage/attachment-store.ts';
import { lastRun } from '../../storage/schedule-runs.ts';
import { listSchedules, type StoredSchedule } from '../../storage/schedules.ts';
import { problemText } from '../format-hub.ts';
import type { Check } from './doctor.ts';

/** What `doctor` says about instructions, schedules and stored attachments. Reads only. */
export function checkHub(db: DatabaseSync, home: string, now: number): Check[] {
  return [checkInstructions(db, home), ...listSchedules(db).map((schedule) => checkSchedule(db, schedule)), checkAttachments(db, home, now)];
}

function checkInstructions(db: DatabaseSync, home: string): Check {
  const name = 'instructions';
  const { problem, revision } = instructionsInForce(db, home);
  // The first command or start of the daemon writes the file.
  if (problem === 'missing' && revision === null) return { name, ok: true, detail: 'not set up yet' };
  if (problem !== null) return { name, ok: false, detail: `${problemText(problem, revision === null ? null : String(revision.id))} Put it back with: mailtrix instructions ${revision === null ? 'set-stdin' : `rollback ${revision.id}`}` };
  return { name, ok: true, detail: revision === null ? 'a change of the file is in force and not in the history yet' : `revision ${revision.id} is in force` };
}

function checkSchedule(db: DatabaseSync, schedule: StoredSchedule): Check {
  const name = `schedule ${schedule.id}`;
  // A list that became empty disabled it, and it cannot be enabled again.
  const isEmpty = schedule.channelIds.length === 0 || schedule.accountIds?.length === 0;
  if (!schedule.enabled && !isEmpty) return { name, ok: true, detail: 'disabled' };
  const run = lastRun(db, schedule.id);
  const problems = [
    ...(reportChannels(db, schedule).length === 0 ? ['no enabled channel'] : []), ...(includedAccounts(db, schedule).length === 0 ? ['no enabled account'] : []),
    ...(schedule.enabled && run?.state === 'failed' ? [`the last run failed (${run.reason})`] : []),
  ];
  if (problems.length > 0) return { name, ok: false, detail: `${schedule.enabled ? '' : 'disabled, '}${problems.join(', ')}` };
  return { name, ok: true, detail: run === null ? 'no run yet' : `the last run is ${run.state}${run.reason === null ? '' : ` (${run.reason})`}` };
}

function checkAttachments(db: DatabaseSync, home: string, now: number): Check {
  const missing = neededFiles(db, now).filter((file) => !isStored(home, file)).length;
  const size = `${(storeSize(home) / (1024 * 1024)).toFixed(1)} MiB stored`;
  return { name: 'attachments', ok: missing === 0, detail: missing === 0 ? size : `${size}; ${missing} ${missing === 1 ? 'file' : 'files'} that a draft or request needs ${missing === 1 ? 'is' : 'are'} missing or damaged. Attach them again and make a new request` };
}
