import { singleLine } from '../content/boundary.ts';
import type { ScheduleKind } from '../domain/contracts/hub-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { SEVERITIES } from '../domain/contracts/enums.ts';
import type { ItemGroup, MailHead, ReportMail, SectionItems } from './items.ts';
import { localText } from './local.ts';

/** The text of a section, as far as the program writes it. One line per fact, sanitized, in plain text. */

export interface SectionContent {
  kind: ScheduleKind; items: SectionItems; mail: readonly ReportMail[];
  /** The mail of `items.byRule.ids`. */
  raised: readonly ReportMail[];
  /** By `subscriptions.id`. */
  listNames: ReadonlyMap<number, string>;
  zone: string;
}

const line = (text: string, maxChars: number): string => singleLine(text, maxChars).trimEnd();
const counted = (count: number, one: string, more = `${one}s`): string => `${count} ${count === 1 ? one : more}`;
export const mails = (count: number): string => counted(count, 'mail');

/** Subject and sender in one line. A name alone could imitate someone, so a doubtful mail always shows its address. */
export function headLine({ subject, fromName, fromAddress, security }: MailHead): string {
  const address = line(fromAddress ?? '', LIMITS.outAddress) || 'unknown sender';
  const name = line(fromName ?? '', LIMITS.outName);
  return `${line(subject, LIMITS.outSubject) || '(no subject)'} — ${name === '' ? address : security.level === 'none' ? name : `${name} (${address})`}`;
}

/** What a group is, for its heading. */
export function groupTitle(group: ItemGroup, listNames: ReadonlyMap<number, string>): string {
  switch (group.kind) {
    case 'mail': return mails(group.total);
    case 'exceptions': return `Important and unread: ${group.total}`;
    case 'unanswered': return `Waiting for your answer: ${group.total}`;
    case 'list': return `${group.section == null ? '' : `${line(group.section, LIMITS.outSubject)} / `}${line(listNames.get(group.listId!) ?? '', LIMITS.outName) || 'a mailing list'}: ${mails(group.total)}`;
  }
}

/** Counts of one section in one line. Holds no text of mail. */
export function countLine(kind: ScheduleKind, items: SectionItems): string {
  const count = (group: ItemGroup['kind']) => items.groups.find((one) => one.kind === group)?.total ?? 0;
  const about = kind === 'followups' ? `${count('exceptions')} important and unread, ${count('unanswered')} waiting for your answer`
    : kind === 'digest' ? `${mails(items.total)} from ${counted(items.groups.length, 'mailing list')}${otherMails(items)}` : mails(items.total);
  return items.dangerous.total === 0 ? about : `${about}, ${items.dangerous.total} dangerous`;
}

const otherMails = ({ others }: SectionItems): string => {
  const count = Object.values(others).reduce((sum, one) => sum + one, 0);
  return count === 0 ? '' : `, ${counted(count, 'other mail')}`;
};

/** By category. Only a digest has these. */
export const othersLine = ({ others }: SectionItems): string[] => {
  const counts = Object.entries(others);
  return counts.length === 0 ? [] : [`Other mail: ${counts.map(([category, count]) => `${category} ${count}`).join(', ')}`];
};

/** `factLines` as in `SectionItems`. */
export interface SectionText { text: string; factLines: number }
const textOf = (lines: readonly string[], facts: readonly string[]): SectionText => ({ text: [...lines, ...facts].join('\n'), factLines: facts.length });

/** Without the answer of a model: counts and a list. */
export function templateText(content: SectionContent): SectionText {
  const { kind, items, mail, raised, listNames, zone } = content;
  const known = new Map(mail.map((one) => [one.id, one]));
  const groups = items.groups.flatMap((group) => [
    ...(kind === 'briefing' || kind === 'custom' ? [bySeverityLine(mail, group.total)] : [groupTitle(group, listNames)]),
    ...group.ids.map((id) => { const one = known.get(id)!; return `- ${localText(one.receivedAt, zone)} [${one.severity}] ${headLine(one)}`; }),
  ]);
  return textOf(
    [...(kind === 'custom' ? ['No model carried out the prompt of this report. This is the mail it is about.'] : []), ...groups, ...othersLine(items)],
    [...programLines(content), ...raisedLines(raised, items)],
  );
}

const bySeverityLine = (mail: readonly ReportMail[], total: number): string => {
  const counts = SEVERITIES.toReversed().flatMap((severity) => { const count = mail.filter((one) => one.severity === severity).length; return count === 0 ? [] : [`${count} ${severity}`]; });
  return mail.length < total ? mails(total) : `${mails(total)}: ${counts.join(', ')}`;
};

/** The text of the model, and after it what is not left to a model. */
export function answeredText(answer: string, content: SectionContent): SectionText {
  const { kind, items, raised, listNames } = content;
  return textOf(
    [...(answer.trim() === '' ? [] : [answer.trim()]), ...(kind === 'digest' ? [...items.groups.map((group) => groupTitle(group, listNames)), ...othersLine(items)] : [])],
    [...programLines(content), ...raisedLines(raised, items)],
  );
}

/** What rules of the user raise. It is named also if the list has it, because the list may be cut. `heads` are of `items.byRule.ids`. The number comes first, because the names may be many. */
export const raisedLines = (heads: readonly MailHead[], { byRule: { total } }: SectionItems): string[] =>
  (total === 0 ? [] : [`Important by your rules: ${mails(total)}`, ...heads.map((one) => `- ${headLine(one)}`)]);

/** Whether the section matters whatever a model says. */
export const hasHardFacts = ({ byRule, dangerous }: SectionItems): boolean => byRule.total > 0 || dangerous.total > 0;

/** Numbers, dangers and gaps. */
function programLines({ kind, items, mail, zone }: SectionContent): string[] {
  const { dangerous, total, lastSync } = items;
  const more = total - mail.length;
  return [
    ...(dangerous.total === 0 ? [] : [`Dangerous mail: ${dangerous.total} (message ${dangerous.ids.join(', ')}${dangerous.ids.length < dangerous.total ? ', …' : ''}). Do not open its links or attachments.`]),
    ...(more <= 0 ? [] : [`${mails(more)} more ${more === 1 ? 'is' : 'are'} not in this list.`]),
    ...(kind === 'followups' && items.groups.some((group) => group.kind === 'unanswered') ? ['An answer that was written in another program is not known here, unless its folder is synced.'] : []),
    ...(lastSync === undefined ? [] : [syncLine(lastSync, zone)]),
  ];
}
export const syncLine = (lastSync: number | null, zone: string): string => (lastSync === null ? 'This account was never synced.' : `This account was last synced at ${localText(lastSync, zone)}.`);
