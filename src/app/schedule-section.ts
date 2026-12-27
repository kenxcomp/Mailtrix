import type { DatabaseSync } from 'node:sqlite';
import { compareSections } from '../digest/sections.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { bySeverity, isNothing, selectItems, type Candidates, type Judgement, type MailRow, type ReportMail } from '../schedule/items.ts';
import { sectionQuestion } from '../schedule/question.ts';
import { answeredText, hasHardFacts, templateText, type SectionText } from '../schedule/section.ts';
import { oldestInWindow } from '../schedule/window.ts';
import { loadRulebook } from '../storage/rulebook.ts';
import { highestMessageId, listNames, mailBodies, mailInWindow, unansweredMail, unreadMail, type MailWindow } from '../storage/schedule-items.ts';
import type { StoredSection } from '../storage/schedule-sections.ts';
import type { ScheduleDefinition } from '../storage/schedules.ts';
import { loadSubject } from '../storage/subjects.ts';
import { readTransaction } from '../storage/transaction.ts';
import type { Question } from '../triage/ports.ts';
import { applyRules, decide } from '../triage/rule-engine.ts';
import type { RunResult } from '../triage/runner.ts';
import { storedSections } from './read/sections.ts';

const DAY_MS = 86_400_000;

export interface SectionWish {
  definition: ScheduleDefinition; accountId: string; zone: string; now: number;
  /** The highest message id that the schedule has dealt with, or null: then `windowStart` counts. */
  coverage: number | null; windowStart: number;
  /** For an account that could not be synced for this run: when it last was. */
  lastSync?: number | null;
}

/** Makes the section of one account for a run or a preview. Stores nothing. `assertHeld` runs in the transaction that authorizes the question. */
export async function composeSection(db: DatabaseSync, wish: SectionWish, ask: <T>(question: Question<T>) => Promise<RunResult<T>>, assertHeld: () => void): Promise<StoredSection> {
  const { definition: { kind, prompt }, accountId, zone, now, lastSync } = wish;
  const { upto, items, mail, raised, bodies, names } = readTransaction(db, () => {
    const newest = Math.max(highestMessageId(db, accountId), wish.coverage ?? 0);
    const selected = selectItems(candidates(db, wish, newest));
    return {
      ...selected, upto: newest, bodies: mailBodies(db, selected.mail.map(({ id }) => id)),
      names: listNames(db, accountId, selected.items.groups.flatMap(({ listId }) => (listId === undefined ? [] : [listId]))),
    };
  });
  const content = { kind, items: lastSync === undefined ? items : { ...items, lastSync }, mail, raised, listNames: names, zone };
  const common = { accountId, items: content.items, upto };
  const written = ({ text, factLines }: SectionText) => ({ text, items: { ...content.items, factLines } });
  if (isNothing(items)) return { ...common, engine: 'none', fallbackReason: null, noteworthy: false, text: '' };
  // Only counts, and what is dangerous. There is nothing to ask a model about.
  if (items.total === 0) return { ...common, engine: 'template', fallbackReason: null, noteworthy: true, ...written(templateText(content)) };
  const result = await ask(sectionQuestion({ ...content, prompt, bodies, now }, assertHeld));
  if (result.answer === null) return { ...common, engine: 'template', fallbackReason: result.reason, noteworthy: true, ...written(templateText(content)) };
  return { ...common, engine: 'llm', fallbackReason: null, noteworthy: result.answer.noteworthy || hasHardFacts(items), ...written(answeredText(result.answer.text, content)) };
}

/** What each kind of report is about (plan 4A, section 6.4). */
function candidates(db: DatabaseSync, { definition: { kind, options }, accountId, now, coverage, windowStart }: SectionWish, upto: number): Candidates {
  const judge = judgeOf(db);
  const judged = (rows: MailRow[]): ReportMail[] => rows.map((row) => ({ ...row, ...judge(row) }));
  const oldest = oldestInWindow(now);
  if (kind === 'followups') {
    const age = (options.unanswered_days ?? LIMITS.unansweredDaysDefault) * DAY_MS;
    return {
      kind, exceptions: judged(unreadMail(db, accountId, oldest)).filter(({ severity }) => severity === 'important' || severity === 'urgent').sort(bySeverity),
      unanswered: judged(unansweredMail(db, accountId, { from: now - LIMITS.unansweredDaysMax * DAY_MS, to: now - age })),
    };
  }
  const window: MailWindow = coverage === null ? { above: 0, since: Math.max(windowStart, oldest), upto } : { above: coverage, since: oldest, upto };
  const mail = judged(mailInWindow(db, accountId, window));
  if (kind !== 'digest') return { kind, mail: mail.filter(({ isBulk }) => kind === 'custom' || !isBulk).sort(bySeverity) };
  const sectionOf = storedSections(db);
  // The mail is newest first, so the lists are too, and sorting by section keeps that.
  const lists = [...Map.groupBy(mail.filter(({ listId }) => listId !== null), ({ listId }) => listId!)].map(([listId, own]) => ({ listId, own, section: sectionOf(listId) }))
    .sort((a, b) => compareSections(a.section, b.section));
  return { kind, lists: lists.map(({ listId, own, section }) => ({ listId, section: section?.title ?? null, mail: own })), others: mail.filter(({ listId }) => listId === null) };
}

/** Category and severity as every list shows them: the rules of this moment, then what was stored, then the defaults. */
function judgeOf(db: DatabaseSync): (row: MailRow) => Judgement {
  const rules = loadRulebook(db).rules.filter((rule) => rule.enabled);
  const canChange = rules.some(({ action }) => action.category !== undefined || action.severity !== undefined);
  return ({ id, category, severity }) => {
    if (!canChange && category !== null && severity !== null) return { category, severity, byRule: false };
    const subject = loadSubject(db, id)!;
    const user = applyRules(rules, subject, category);
    const byRule = user.severity === 'important' || user.severity === 'urgent';
    if (category === null || severity === null) return { ...decided(decide(subject, rules, null, null)), byRule };
    return { category: user.category ?? category, severity: user.severity ?? severity, byRule };
  };
}
const decided = ({ category, severity }: Omit<Judgement, 'byRule'>) => ({ category, severity });
