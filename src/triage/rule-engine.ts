import { SECURITY_LEVELS, SEVERITIES, type Category, type FallbackReason, type Severity } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { ModelAnswer, RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';
import { untrustedText } from '../domain/text.ts';
import type { SecuritySignals, TriageDecision } from '../domain/types.ts';

/** Pure functions: the MCP process uses them too. */

export interface TriageSubject {
  accountId: string; accountAddress: string;
  subject: string; fromAddress: string | null; to: string[];
  bodyText: string; bodyMain: string;
  isBulk: boolean; hasAttachment: boolean;
  security: SecuritySignals;
}
export interface Rule { name: string; enabled: boolean; match: RuleMatch; action: RuleAction }

export interface RuleOutcome {
  category: Category | null; severity: Severity | null; mute: boolean;
  /** The rule that set the severity, or else the category. */
  ruleName: string | null;
}

const SUMMARY_CHARS = 200;

/** `rules` in position order. The first match that sets a field wins. */
export function applyRules(rules: readonly Rule[], subject: TriageSubject): RuleOutcome {
  const outcome: RuleOutcome = { category: null, severity: null, mute: false, ruleName: null };
  let severityRule: string | null = null;
  let categoryRule: string | null = null;
  for (const rule of rules) {
    if (!rule.enabled || !matches(rule.match, subject)) continue;
    if (outcome.severity === null && rule.action.severity) { outcome.severity = rule.action.severity; severityRule = rule.name; }
    if (outcome.category === null && rule.action.category) { outcome.category = rule.action.category; categoryRule = rule.name; }
    if (rule.action.mute) outcome.mute = true;
  }
  outcome.ruleName = severityRule ?? categoryRule;
  return outcome;
}

export function matches(match: RuleMatch, subject: TriageSubject): boolean {
  const from = subject.fromAddress?.toLowerCase() ?? '';
  const contains = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());
  return (match.account_id === undefined || match.account_id === subject.accountId)
    && (match.from_address === undefined || match.from_address.trim().toLowerCase() === from)
    && (match.from_domain === undefined || inDomain(from, match.from_domain))
    && (match.subject_contains === undefined || contains(subject.subject, match.subject_contains))
    && (match.body_contains === undefined || contains(subject.bodyText, match.body_contains))
    && (match.is_bulk === undefined || match.is_bulk === subject.isBulk)
    && (match.has_attachment === undefined || match.has_attachment === subject.hasAttachment)
    && (match.min_security_level === undefined || SECURITY_LEVELS.indexOf(subject.security.level) >= SECURITY_LEVELS.indexOf(match.min_security_level));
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
  const user = applyRules(rules, subject);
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
