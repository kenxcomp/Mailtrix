import { sanitize, unwrap } from '../content/boundary.ts';
import type { InstructionProblem } from '../domain/contracts/hub-names.ts';
import type { CliResultOf } from '../domain/contracts/write-schemas.ts';
import type { WrappedText } from '../domain/text.ts';
import { plainLine, table, time } from './format.ts';

/** Text for a terminal about instructions and schedules. The user's own words are sanitized too: they can have been pasted from anywhere. */

const PROBLEMS: Record<InstructionProblem, string> = {
  missing: 'it is missing', not_regular: 'it is a link, a folder or something else that is no file', unreadable: 'it cannot be read', too_large: 'it is too large', not_utf8: 'it is not text in UTF-8',
};
export const problemText = (problem: InstructionProblem, revision: string | null): string =>
  `MAILTRIX.md is not used, because ${PROBLEMS[problem]}. ${revision === null ? 'There are no instructions in force' : `Revision ${revision} is in force`}.`;

export const historyText = ({ revisions }: CliResultOf<'instructions history'>): string => table([
  ['REVISION', 'TIME', 'ORIGIN', 'BYTES', 'SHA-256'],
  ...revisions.map((r) => [r.revision, time(r.created_at), r.restored_from === null ? r.origin : `${r.origin} to ${r.restored_from}`, r.bytes, r.sha256.slice(0, 12)]),
]);

type Run = NonNullable<CliResultOf<'schedule list'>['schedules'][number]['last_run']>;
const outcome = ({ state, reason }: Pick<Run, 'state'> & { reason: string | null }): string => (reason === null ? state : `${state} (${reason})`);

export function schedulesText({ schedules }: CliResultOf<'schedule list'>): string {
  if (schedules.length === 0) return 'No schedules.';
  return table([
    ['ID', 'KIND', 'CRON', 'ZONE', 'NEXT', 'LAST RUN', 'TITLE'],
    ...schedules.map((s) => [s.id, s.kind, s.cron, s.timezone ?? 'local', !s.enabled ? 'disabled' : s.next_at === null ? 'never' : time(s.next_at), s.last_run === null ? '-' : outcome(s.last_run), plainLine(s.title)]),
  ]);
}

export function scheduleText(s: CliResultOf<'schedule show'>): string {
  const run = s.last_run;
  return [
    `Schedule ${s.id}: ${plainLine(s.title)}`,
    `Kind: ${s.kind}   Cron: ${s.cron}   Zone: ${s.timezone ?? 'that of this computer'}   After a pause: ${s.catch_up === 'latest' ? 'one late report' : 'no late report'}`,
    `Accounts: ${s.account_ids === null ? 'all' : s.account_ids.join(', ') || 'none'}   Channels: ${s.channel_ids.join(', ') || 'none'}${s.unanswered_days === null ? '' : `   Unanswered for: ${s.unanswered_days} days`}${s.always ? '   Also when there is nothing to say' : ''}`,
    ...(s.prompt === null ? [] : ['Prompt:', ...indented(s.prompt)]),
    s.enabled ? `Next: ${s.next.map(({ local, timezone }) => `${local} ${timezone}`).join(', ') || 'never'}` : 'Disabled',
    ...(run === null ? ['No run yet.'] : [
      '', `Last run: ${run.id}, ${outcome(run)}, ${run.trigger}${run.slot === null ? '' : ` for ${time(run.slot)}`}${run.finished_at === null ? '' : `, ended ${time(run.finished_at)}`}${run.missed === 0 ? '' : `, ${run.missed} earlier missed`}`,
      ...run.deliveries.map(({ channel, state, reason, sent_at: sent }) => `  ${channel}: ${reason === null ? state : `${state} (${reason})`}${sent === null ? '' : ` ${time(sent)}`}`), ...sectionLines(run.sections),
    ]),
  ].join('\n');
}

export function previewText({ state, reason, sections }: CliResultOf<'schedule run'>): string {
  return [`A run would end as ${outcome({ state, reason })} now. Nothing was stored or delivered.`, ...sectionLines(sections)].join('\n');
}

const indented = (text: string): string[] => sanitize(text).split('\n').map((line) => `  ${line}`);
/** Every line is indented, so none of them can look like a line of Mailtrix. */
const sectionLines = (sections: CliResultOf<'schedule run'>['sections']): string[] => sections.flatMap((s) => [
  '', `${s.account_id} (${s.engine === 'llm' ? 'written by a model' : s.engine === 'template' ? s.fallback_reason === null ? 'only counts' : `no model answered: ${s.fallback_reason}` : 'nothing new'}${s.noteworthy || s.engine === 'none' ? '' : ', not noteworthy'}):`,
  ...(unwrap(s.text as WrappedText) === '' ? [] : indented(unwrap(s.text as WrappedText))),
]);
