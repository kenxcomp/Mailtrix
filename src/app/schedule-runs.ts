import type { DatabaseSync } from 'node:sqlite';
import type { RunReason } from '../domain/contracts/hub-names.ts';
import type { AccountConfig } from '../domain/types.ts';
import { listAccounts } from '../storage/accounts.ts';
import { listChannels } from '../storage/channel-store.ts';
import { insertDeliveries } from '../storage/report-deliveries.ts';
import { moveCoverage } from '../storage/schedule-coverage.ts';
import { assertHeld, endRun, type ClaimedRun, type StoredRun } from '../storage/schedule-runs.ts';
import { readSections, type StoredSection } from '../storage/schedule-sections.ts';
import { getSchedule, type ScheduleDefinition } from '../storage/schedules.ts';

/** The enabled accounts of a report, by id. A run also asks its schedule of this moment: an account that was removed and added again is another one. */
export function includedAccounts(db: DatabaseSync, definition: Pick<ScheduleDefinition, 'accountIds'>, run?: StoredRun): AccountConfig[] {
  const now = run ? getSchedule(db, run.scheduleId)?.accountIds : null;
  return listAccounts(db).filter(({ id, enabled }) => enabled && (definition.accountIds?.includes(id) ?? true) && (now?.includes(id) ?? true));
}

/** The enabled channels of a report, in its order. For a run those that were in the schedule when it began and still are. */
export function reportChannels(db: DatabaseSync, definition: Pick<ScheduleDefinition, 'channelIds'>, run?: StoredRun): string[] {
  const now = run ? getSchedule(db, run.scheduleId)?.channelIds ?? [] : definition.channelIds;
  const enabled = new Set(listChannels(db).filter((channel) => channel.enabled).map(({ id }) => id));
  return definition.channelIds.filter((id) => now.includes(id) && enabled.has(id));
}

/** Why a report with these sections is not delivered, or null if it is. */
export function reasonAgainst(sections: readonly Pick<StoredSection, 'engine' | 'noteworthy'>[], always: boolean): RunReason | null {
  if (sections.length === 0) return 'no_account';
  if (always || sections.some(({ noteworthy }) => noteworthy)) return null;
  return sections.every(({ engine }) => engine === 'none') ? 'nothing_new' : 'not_noteworthy';
}

/** The end of a run, how far it has read, and the rows for its channels. Call in one transaction. A run by hand takes nothing from the next report. */
export function finishRun(db: DatabaseSync, run: ClaimedRun, now: number): void {
  assertHeld(db, run, now);
  const channels = reportChannels(db, run.definition, run);
  const against = reasonAgainst(readSections(db, run.id), run.definition.options.always ?? false);
  const reason = against ?? (channels.length === 0 ? 'no_channel' : null);
  if (run.trigger !== 'manual' && (reason === null || reason === 'nothing_new' || reason === 'not_noteworthy')) moveCoverage(db, run.scheduleId, run.id);
  endRun(db, run, reason, now);
  if (reason === null) insertDeliveries(db, run.id, channels, now);
}
