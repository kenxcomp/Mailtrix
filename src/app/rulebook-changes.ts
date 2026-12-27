import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit, type AuditActor } from '../storage/audit.ts';
import { endWorkOfWithdrawnRules } from '../storage/operations.ts';
import { authorizeRule, bumpRulebook, insertRule, loadRulebook, type StoredRule } from '../storage/rulebook.ts';
import { listSections } from '../storage/section-store.ts';
import { isActing } from '../triage/rule-engine.ts';
import { required } from './service-context.ts';
import { validRule, type ValidRule } from './validation.ts';

/** Changes of the rules, each inside a transaction of the caller, who has the user's confirmation if a rule acts. */

/** Every change bumps the version and is audited, in the transaction of the change. It also ends the work of a rule that lost its permission. */
export function changeRulebook(db: DatabaseSync, actor: AuditActor, now: number, action: string, fn: () => number): number {
  const id = fn();
  bumpRulebook(db);
  writeAudit(db, { at: now, actor, event: 'rulebook.changed', detail: { action, id } });
  endWorkOfWithdrawnRules(db, actor, now, { running: true });
  return id;
}

export const findRule = (db: DatabaseSync, id: number): StoredRule => required(loadRulebook(db).rules.find((rule) => rule.id === id) ?? null, 'rule');
export const checkedRule = (db: DatabaseSync, input: ValidRule): ValidRule => validRule(input, (id) => getAccount(db, id)?.provider ?? null);

/** `authorization` only for a rule that acts and that the user has confirmed. */
export function addRule(db: DatabaseSync, actor: AuditActor, now: number, valid: ValidRule, authorization: string | null): number {
  return changeRulebook(db, actor, now, 'rule.add', () => {
    const section = valid.action.digest_section;
    if (section !== undefined && !listSections(db).some(({ id }) => id === section)) throw new MailtrixError('invalid_input', 'the rule names a digest section that does not exist');
    const id = insertRule(db, valid);
    if (authorization !== null) authorizeRule(db, id, authorization);
    return id;
  });
}

/** `authorization` counts for a rule that acts. */
export function setRuleEnabled(db: DatabaseSync, actor: AuditActor, now: number, id: number, enabled: boolean, authorization: string | null = null): void {
  changeRulebook(db, actor, now, enabled ? 'rule.enable' : 'rule.disable', () => {
    mustChange(db, 'UPDATE rules SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id], 'rule', id);
    if (enabled && authorization !== null && isActing(findRule(db, id).action)) authorizeRule(db, id, authorization);
    return id;
  });
}

export function removeRule(db: DatabaseSync, actor: AuditActor, now: number, id: number): void {
  changeRulebook(db, actor, now, 'rule.remove', () => mustChange(db, 'DELETE FROM rules WHERE id = ?', [id], 'rule', id));
}

export function mustChange(db: DatabaseSync, sql: string, values: number[], what: string, id: number): number {
  if (db.prepare(sql).run(...values).changes === 0) throw new MailtrixError('not_found', `no such ${what}`);
  return id;
}
