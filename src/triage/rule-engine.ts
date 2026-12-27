import { SECURITY_LEVELS, SEVERITIES, type Category, type FallbackReason, type Priority, type Severity } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { ACTING_RULE_ACTIONS, MODEL_DEPENDENT_CONDITIONS, type ModelAnswer, type RuleAction, type RuleMatch } from '../domain/contracts/schemas.ts';
import { untrustedText } from '../domain/text.ts';
import type { SecuritySignals, TriageDecision } from '../domain/types.ts';

/** Pure functions: the MCP process uses them too. */

export interface TriageSubject {
  accountId: string; accountAddress: string;
  subject: string; fromName: string | null; fromAddress: string | null; to: string[];
  bodyText: string; bodyMain: string;
  isBulk: boolean; hasAttachment: boolean;
  security: SecuritySignals;
  priority: Priority | null; listKey: string | null;
  /** The highest stored severity of earlier messages in the thread. */
  threadSeverity: Severity | null;
  /** A visible message of the thread is flagged. */
  threadFlagged: boolean;
}
export interface Rule { name: string; enabled: boolean; match: RuleMatch; action: RuleAction }

export interface RuleOutcome {
  category: Category | null; severity: Severity | null; mute: boolean; digestSection: string | null;
  /** The rule that set the severity, or else the category. */
  ruleName: string | null;
}

const SUMMARY_CHARS = 200;

/** A standing permission: it changes something outside of Mailtrix or writes a draft (plan 3, section 6.7). */
export const isActing = (action: RuleAction): boolean => ACTING_RULE_ACTIONS.some((name) => action[name] !== undefined);

/**
 * `rules` in position order. The first match that sets a field wins. `category` is what the model said, or what is
 * stored since. Rules without a category condition come first and may replace it, and all rules then see the result.
 * `own` is the user's word about this one message: it goes before both, but the message keeps the severity it had.
 */
export function applyRules(rules: readonly Rule[], subject: TriageSubject, category: Category | null, own: Category | null = null): RuleOutcome {
  const categoryRule = categoryRuleFor(rules, subject);
  const matching = matchingRules(rules, subject, category, own);
  const severityRule = (own === null ? matching : matchingRules(rules, subject, category)).find(({ action }) => action.severity !== undefined);
  return {
    category: own ?? categoryRule?.action.category ?? null, severity: severityRule?.action.severity ?? null, mute: matching.some(({ action }) => action.mute),
    digestSection: matching.find(({ action }) => action.digest_section !== undefined)?.action.digest_section ?? null,
    ruleName: (severityRule ?? categoryRule)?.name ?? null,
  };
}

const categoryRuleFor = (rules: readonly Rule[], subject: TriageSubject): Rule | undefined =>
  rules.find(({ enabled, match, action }) => enabled && action.category !== undefined && match.category === undefined && matches(match, subject, null));

/** Every enabled rule that matches, judged by the category that the mail ends up with. */
export function matchingRules(rules: readonly Rule[], subject: TriageSubject, category: Category | null, own: Category | null = null): Rule[] {
  const effective = own ?? categoryRuleFor(rules, subject)?.action.category ?? category ?? defaultsFor(subject).category;
  return rules.filter(({ enabled, match }) => enabled && matches(match, subject, effective));
}

/**
 * Which rule decides about each acting action: the first one that matches, is enabled and has the user's confirmation. A
 * condition that a model can decide is refused when a rule is added; a rule that has one all the same does not act.
 */
export function actingRules<T extends Rule & { authorization: string | null }>(rules: readonly T[], subject: TriageSubject): Partial<Record<(typeof ACTING_RULE_ACTIONS)[number], T>> {
  const acting = rules.filter(({ enabled, authorization, match, action }) => enabled && authorization !== null && isActing(action)
    && MODEL_DEPENDENT_CONDITIONS.every((name) => match[name] === undefined) && matches(match, subject, null));
  return Object.fromEntries(ACTING_RULE_ACTIONS.flatMap((name) => {
    const rule = acting.find(({ action }) => action[name] !== undefined);
    return rule ? [[name, rule]] : [];
  }));
}

/** `category` is the effective one. */
export function matches(match: RuleMatch, subject: TriageSubject, category: Category | null): boolean {
  const from = subject.fromAddress?.toLowerCase() ?? '';
  const contains = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());
  const atLeast = <T>(order: readonly T[], value: T | null, wanted: T) => value !== null && order.indexOf(value) >= order.indexOf(wanted);
  return (match.account_id === undefined || match.account_id === subject.accountId)
    && (match.from_address === undefined || match.from_address.trim().toLowerCase() === from)
    && (match.from_domain === undefined || inDomain(from, match.from_domain))
    && (match.from_name_contains === undefined || contains(subject.fromName ?? '', match.from_name_contains))
    && (match.subject_contains === undefined || contains(subject.subject, match.subject_contains))
    && (match.body_contains === undefined || contains(subject.bodyText, match.body_contains))
    && (match.keywords_any === undefined || match.keywords_any.some((word) => contains(subject.subject, word) || contains(subject.bodyText, word)))
    && (match.category === undefined || match.category === category)
    && (match.is_bulk === undefined || match.is_bulk === subject.isBulk)
    && (match.has_attachment === undefined || match.has_attachment === subject.hasAttachment)
    && (match.min_security_level === undefined || atLeast(SECURITY_LEVELS, subject.security.level, match.min_security_level))
    && (match.security_codes_any === undefined || match.security_codes_any.some((code) => subject.security.codes.includes(code)))
    && (match.list_key === undefined || match.list_key.trim().toLowerCase() === subject.listKey?.toLowerCase())
    && (match.min_thread_severity === undefined || atLeast(SEVERITIES, subject.threadSeverity, match.min_thread_severity))
    && (match.thread_flagged === undefined || match.thread_flagged === subject.threadFlagged)
    && (match.priority === undefined || match.priority === subject.priority);
}

function inDomain(address: string, domain: string): boolean {
  const host = address.slice(address.lastIndexOf('@') + 1);
  const wanted = domain.trim().toLowerCase().replace(/^@/, '').replace(/^\.|\.$/g, '');
  return address.includes('@') && wanted !== '' && (host === wanted || host.endsWith(`.${wanted}`));
}

/**
 * Plan section 6.7, field by field: user rules, then the model, then defaults. The model can set category,
 * severity and summary only, and its severity is capped for mail at level `high`.
 */
export function decide(subject: TriageSubject, rules: readonly Rule[], model: ModelAnswer | null, fallbackReason: FallbackReason | null): TriageDecision {
  const user = applyRules(rules, subject, model?.category ?? null);
  const defaults = defaultsFor(subject);
  const modelSeverity = model && subject.security.level === 'high' ? atMost(model.severity, 'important') : model?.severity;
  const reason = model?.reason || (user.ruleName !== null ? `Rule: ${user.ruleName}` : defaults.reason);
  return {
    engine: model ? 'llm' : 'rules',
    category: user.category ?? model?.category ?? defaults.category,
    severity: user.severity ?? modelSeverity ?? defaults.severity,
    mute: user.mute, stormExempt: user.severity === 'urgent',
    summary: untrustedText(model?.summary.trim() || plainSummary(subject)),
    reason: untrustedText(reason), fallbackReason: model ? null : fallbackReason,
  };
}

function defaultsFor(subject: TriageSubject): { category: Category; severity: Severity; reason: string } {
  if (subject.isBulk) return { category: 'newsletter', severity: 'low', reason: 'Bulk mail' };
  const own = subject.accountAddress.toLowerCase();
  if (subject.to.some((address) => address.toLowerCase() === own)) return { category: 'other', severity: 'important', reason: 'Addressed directly to you' };
  return { category: 'other', severity: 'normal', reason: 'No rule matched' };
}

function atMost(severity: Severity, cap: Severity): Severity {
  return SEVERITIES[Math.min(SEVERITIES.indexOf(severity), SEVERITIES.indexOf(cap))]!;
}

function plainSummary({ bodyMain, subject }: TriageSubject): string {
  const text = bodyMain.replace(/\s+/gu, ' ').trim() || subject;
  const chars = [...text];
  return (chars.length > SUMMARY_CHARS ? `${chars.slice(0, SUMMARY_CHARS - 1).join('')}…` : text).slice(0, LIMITS.modelSummaryMaxChars);
}
