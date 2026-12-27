import type { DatabaseSync } from 'node:sqlite';
import { RUN_REASON_STATES, type ScheduleKind } from '../domain/contracts/hub-names.ts';
import { programFacts } from '../schedule/section.ts';
import { windowStart } from '../schedule/window.ts';
import { getStatus } from '../storage/accounts.ts';
import { mailHeads } from '../storage/schedule-items.ts';
import type { StoredSection } from '../storage/schedule-sections.ts';
import type { StoredSchedule } from '../storage/schedules.ts';
import { StaleAccountError } from '../storage/writer.ts';
import type { ReportSection, SchedulePreview } from './hub-services.ts';
import { commandRunner } from './model-runner.ts';
import { includedAccounts, reasonAgainst, reportChannels } from './schedule-runs.ts';
import { composeSection } from './schedule-section.ts';
import type { ServiceContext } from './service-context.ts';

/** The report that a run by hand would give now, with the mail that is stored. Only a question to a model leaves something behind: its count and its row in the log. */
export async function previewSchedule(context: ServiceContext, schedule: StoredSchedule): Promise<SchedulePreview> {
  const { db, now, zone } = context;
  const accounts = includedAccounts(db, schedule);
  if (reportChannels(db, schedule).length === 0) return { state: 'failed', reason: 'no_channel', sections: [] };
  const runner = commandRunner(context);
  const at = now();
  const here = schedule.timezone ?? zone();
  const sections: StoredSection[] = [];
  for (const { id, generation } of accounts) {
    const { errorCode, lastSuccessAt } = getStatus(db, id);
    try {
      sections.push(await composeSection(db, {
        definition: schedule, accountId: id, zone: here, now: at, windowStart: windowStart(schedule.cron, here, at), coverage: null, ...(errorCode === null ? {} : { lastSync: lastSuccessAt }),
      }, (question) => runner.ask({ id, generation }, question, new AbortController().signal), () => {}));
    } catch (error) {
      // Changed while the report was made. A run would go on without it, too.
      if (!(error instanceof StaleAccountError)) throw error;
    }
  }
  const reason = reasonAgainst(sections, schedule.options.always ?? false);
  return { state: reason === null ? 'done' : RUN_REASON_STATES[reason], reason, sections: sections.map((section) => toReportSection(db, schedule.kind, here, section)) };
}

/** The section as the user reads it here: whole, with what the program says about it. */
export function toReportSection(db: DatabaseSync, kind: ScheduleKind, zone: string, { accountId, engine, fallbackReason, noteworthy, text, items }: StoredSection): ReportSection {
  const { counts, names } = programFacts(kind, items, mailHeads(db, accountId, items.byRule.ids), zone);
  return { accountId, engine, fallbackReason, noteworthy, text: [text, ...counts, ...names].filter((line) => line !== '').join('\n') };
}
