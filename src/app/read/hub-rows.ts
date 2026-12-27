import { wrapUntrusted } from '../../content/boundary.ts';
import type { CliResultOf } from '../../domain/contracts/write-schemas.ts';
import type { InstructionRevision, InstructionText, ReportSection, Schedule, ScheduleDetails, SchedulePreview, ScheduleRun } from '../hub-services.ts';

/** Instructions and schedules as `--json` shows them. Only the text of a section can come from mail or a model, so only that is wrapped. */

const epoch = (date: Date | null): number | null => date?.getTime() ?? null;

export const toInstructionResult = ({ revision, sha256, bytes, content, problem }: InstructionText): CliResultOf<'instructions show'> => ({ revision, sha256, bytes, content, problem });

export const toHistoryResult = (revisions: readonly InstructionRevision[]): CliResultOf<'instructions history'> => ({
  revisions: revisions.map(({ revision, createdAt, origin, bytes, sha256, restoredFrom }) => ({ revision, created_at: createdAt.getTime(), origin, bytes, sha256, restored_from: restoredFrom })),
});

const toRun = ({ id, trigger, state, reason, slot, missed, createdAt, finishedAt }: ScheduleRun) =>
  ({ id, trigger, state, reason, slot: epoch(slot), missed, created_at: createdAt.getTime(), finished_at: epoch(finishedAt) });
const toSections = (sections: readonly ReportSection[]) => sections.map(({ accountId, engine, fallbackReason, noteworthy, text }) =>
  ({ account_id: accountId, engine, fallback_reason: fallbackReason, noteworthy, text: wrapUntrusted(text) }));

export function toScheduleRow({ id, title, kind, cron, timezone, accountIds, channelIds, unansweredDays, always, catchUp, enabled, nextAt, lastRun }: Schedule): CliResultOf<'schedule list'>['schedules'][number] {
  return {
    id, title, kind, cron, timezone, account_ids: accountIds, channel_ids: channelIds, unanswered_days: unansweredDays, always, catch_up: catchUp, enabled, next_at: epoch(nextAt),
    last_run: lastRun && toRun(lastRun),
  };
}

export function toScheduleResult(details: ScheduleDetails): CliResultOf<'schedule show'> {
  const { prompt, next, lastRun } = details;
  return {
    ...toScheduleRow(details), prompt, next: next.map(({ at, timezone, local }) => ({ at: at.getTime(), timezone, local })),
    last_run: lastRun && {
      ...toRun(lastRun), sections: toSections(lastRun.sections),
      deliveries: lastRun.deliveries.map(({ channel, state, reason, sentAt }) => ({ channel, state, reason, sent_at: epoch(sentAt) })),
    },
  };
}

export const toPreviewResult = ({ state, reason, sections }: SchedulePreview): CliResultOf<'schedule run'> => ({ state, reason, sections: toSections(sections) });
