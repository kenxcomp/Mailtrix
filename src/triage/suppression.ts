import type { ModelAnswer } from '../domain/contracts/schemas.ts';
import { matchingRules, type Rule, type TriageSubject } from './rule-engine.ts';

/**
 * Whether the alert about a mail stays away because the user's standing instructions ask for it (invariant I-29). Only the alert:
 * severity, category and summary stay what they are. `instructed`: the question that the model answered had instructions in it.
 */
export function hidesAlert(subject: TriageSubject, rules: readonly Rule[], answer: Pick<ModelAnswer, 'category' | 'notify'> | null, instructed: boolean): boolean {
  if (answer?.notify !== false || !instructed || subject.security.level !== 'none') return false;
  return !matchingRules(rules, subject, answer.category).some(({ action }) => action.severity === 'important' || action.severity === 'urgent');
}
