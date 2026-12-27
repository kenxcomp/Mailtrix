import { SEVERITIES, type Category, type Severity } from '../domain/contracts/enums.ts';
import type { ScheduleKind } from '../domain/contracts/hub-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { SecuritySignals } from '../domain/types.ts';

/** One mail that a report can be about, without its body. All text is untrusted. */
export interface MailRow {
  id: number; subject: string; fromName: string | null; fromAddress: string | null; receivedAt: number; isBulk: boolean; security: SecuritySignals;
  /** As stored. Null before the mail was triaged. */
  category: Category | null; severity: Severity | null;
  /** The mailing list, `subscriptions.id`. */
  listId: number | null;
}
/** Who wrote what, and whether to believe it. */
export type MailHead = Pick<MailRow, 'subject' | 'fromName' | 'fromAddress' | 'security'>;

/** What counts for a mail now, with the rules of this moment. `byRule`: a rule of the user makes it `important` or `urgent`. */
export interface Judgement { category: Category; severity: Severity; byRule: boolean }
export type ReportMail = MailRow & Judgement;

/** Mail that belongs together. `total` also counts mail beyond the limit, `ids` does not. */
export interface ItemGroup {
  kind: 'mail' | 'exceptions' | 'unanswered' | 'list';
  /** Of a mailing list: `subscriptions.id`, and the title that the user gave its section of the digest. */
  listId?: number; section?: string | null;
  total: number; ids: number[];
}

/** What a section is about, as ids and counts. No text of mail, so that a channel that may show none can still use it. */
export interface SectionItems {
  /** Also mail beyond the limit. */
  total: number; groups: ItemGroup[];
  /** Only `digest`: counts of the mail that is from no mailing list. */
  others: Partial<Record<Category, number>>;
  /** Mail that a rule of the user raises, wherever it is in the window. `ids` holds the first by severity, also mail that no group names. */
  byRule: { total: number; ids: number[] };
  /** Mail of security level `high`, also beyond the limit. */
  dangerous: { total: number; ids: number[] };
  /** How many lines at the end of the text of the section are facts of the program. A channel with little room cuts the text before them. */
  factLines: number;
  /** Set if the account could not be synced for this run: when it last was, or null if never. */
  lastSync?: number | null;
}

/** The mail of each group, in the order of the report. For `digest` the lists come in the order of their sections. */
export type Candidates =
  | { kind: Exclude<ScheduleKind, 'digest' | 'followups'>; mail: ReportMail[] }
  | { kind: 'followups'; exceptions: ReportMail[]; unanswered: ReportMail[] }
  | { kind: 'digest'; lists: { listId: number; section: string | null; mail: ReportMail[] }[]; others: ReportMail[] };

/** By severity, then newest first. */
export function bySeverity(a: ReportMail, b: ReportMail): number {
  return SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) || b.receivedAt - a.receivedAt || b.id - a.id;
}

/** Whether there is nothing to report. A digest also counts mail that is from no mailing list. */
export const isNothing = ({ total, others }: SectionItems): boolean => total === 0 && Object.keys(others).length === 0;

/** Takes the first `LIMITS.sectionItemsMax` mails and counts the rest. A mail in two groups is one item. `raised` is the mail of `items.byRule.ids`. */
export function selectItems(candidates: Candidates): { items: SectionItems; mail: ReportMail[]; raised: ReportMail[] } {
  const groups = groupsOf(candidates);
  const all = new Map(groups.flatMap(({ mail }) => mail.map((one) => [one.id, one] as const)));
  const mail = [...all.values()].slice(0, LIMITS.sectionItemsMax);
  const chosen = new Set(mail.map(({ id }) => id));
  const others = candidates.kind === 'digest' ? candidates.others : [];
  // Hard facts are about the whole window, not only about what the list names.
  const window = [...all.values(), ...others];
  const dangerous = window.filter(({ security }) => security.level === 'high');
  const byRule = window.filter((one) => one.byRule).sort(bySeverity);
  const raised = byRule.slice(0, LIMITS.sectionItemsMax);
  return {
    mail, raised,
    items: {
      total: all.size, groups: groups.map(({ mail: own, ...group }) => ({ ...group, total: own.length, ids: own.flatMap(({ id }) => (chosen.has(id) ? [id] : [])) })),
      others: Object.fromEntries([...Map.groupBy(others, ({ category }) => category)].map(([category, found]) => [category, found.length])),
      byRule: { total: byRule.length, ids: raised.map(({ id }) => id) },
      dangerous: { total: dangerous.length, ids: dangerous.slice(0, LIMITS.sectionItemsMax).map(({ id }) => id) }, factLines: 0,
    },
  };
}

function groupsOf(candidates: Candidates): (Pick<ItemGroup, 'kind' | 'listId' | 'section'> & { mail: ReportMail[] })[] {
  if (candidates.kind === 'digest') return candidates.lists.map((list) => ({ kind: 'list', ...list }));
  if (candidates.kind !== 'followups') return candidates.mail.length === 0 ? [] : [{ kind: 'mail', mail: candidates.mail }];
  const { exceptions, unanswered } = candidates;
  return [{ kind: 'exceptions' as const, mail: exceptions }, { kind: 'unanswered' as const, mail: unanswered }].filter(({ mail }) => mail.length > 0);
}
