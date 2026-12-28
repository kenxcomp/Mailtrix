import type { DatabaseSync } from 'node:sqlite';
import { createSectionResolver } from '../../digest/sections.ts';
import type { DigestSection } from '../../domain/types.ts';
import { loadRulebook } from '../../storage/rulebook.ts';
import { listSections, sectionBasis } from '../../storage/section-store.ts';
import { loadSubject, storedCategory } from '../../storage/subjects.ts';
import { applyRules } from '../../triage/rule-engine.ts';

/** Finds the section of a mailing list by its id, with the assignments, rules and mail of this moment. */
export function storedSections(db: DatabaseSync): (subscriptionId: number) => DigestSection | null {
  const rules = loadRulebook(db).rules.filter((rule) => rule.enabled);
  const usesSections = rules.some(({ action }) => action.digest_section !== undefined);
  return createSectionResolver(listSections(db), (id) => sectionBasis(db, id), (messageId) => {
    if (!usesSections) return null;
    const { category, own } = storedCategory(db, messageId);
    return applyRules(rules, loadSubject(db, messageId)!, category, own).digestSection;
  });
}
