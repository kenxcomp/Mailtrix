import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { instructionsInForce } from '../app/instruction-state.ts';
import { assertPolicy } from '../app/requests.ts';
import { addRule, checkedRule, findRule, removeRule, setRuleEnabled } from '../app/rulebook-changes.ts';
import { assignSection } from '../app/section-service.ts';
import { categorize } from '../app/user-category.ts';
import { CHAT_RULE_ACTIONS, type LocalConfirmationKind } from '../domain/contracts/chat-names.ts';
import type { ConfirmationContent } from '../domain/contracts/chat-schemas.ts';
import type { RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AuditDetail } from '../storage/audit.ts';
import type { StoredRule } from '../storage/rulebook.ts';
import { sectionBasis } from '../storage/section-store.ts';
import { readSource } from '../storage/source-messages.ts';
import { storedCategory } from '../storage/subjects.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { isActing } from '../triage/rule-engine.ts';

/** Changes inside of Mailtrix that a chat can ask for (plan 4B, sections 6.8, 6.10 and 6.12). Everything runs in a transaction of the caller. */
export type LocalContent = { [K in LocalConfirmationKind]: { kind: K; content: ConfirmationContent<K> } }[LocalConfirmationKind];
type Wish = { [K in LocalConfirmationKind]: { kind: K; value: ConfirmationContent<K>['value'] } }[LocalConfirmationKind];
export type RuleInput = { name: string; match: RuleMatch; action: RuleAction };

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The SHA-256 of what the change takes the place of at this moment. Null: of nothing. */
export function replacedNow(db: DatabaseSync, home: string, change: Wish): string | null {
  switch (change.kind) {
    case 'instructions': return instructionsInForce(db, home).sha256;
    case 'category': return digest({ message_id: change.value.message_id, category: storedCategory(db, change.value.message_id).own });
    case 'section': return digest({ subscription_id: change.value.subscription_id, section: sectionBasis(db, change.value.subscription_id).assigned });
    case 'rule_add': return null;
    default: return digest(ruleValue(findRule(db, change.value.rule_id)));
  }
}

/** A stored rule in the form of a confirmation. */
export const ruleValue = ({ id, name, match, action, enabled }: StoredRule) => ({ rule_id: id, name, match, action, enabled });

/** A rule that a chat may change names the account that is worked on, and no other can. */
export function ruleOfChat(db: DatabaseSync, accountId: string, id: number): StoredRule {
  const rule = findRule(db, id);
  if (rule.match.account_id !== accountId) throw new MailtrixError('conflict', 'this rule is not only for this account; change it at the terminal');
  return rule;
}

/** What a rule needs before a chat can add or enable it. Throws a refusal where the policy does not allow it. */
export function assertRuleOfChat(db: DatabaseSync, accountId: string, action: RuleAction): void {
  const known: readonly string[] = CHAT_RULE_ACTIONS;
  if (Object.entries(action).some(([name, value]) => value !== undefined && !known.includes(name))) throw new MailtrixError('unsupported', `a rule from a chat can only have the actions ${CHAT_RULE_ACTIONS.join(', ')}`);
  if (isActing(action)) assertPolicy(readWriteSettings(db, accountId), action.move_to !== undefined ? 'move' : action.archive ? 'archive' : 'label');
}

/** Everything but the instructions, which have a transaction of their own. `authorization` names the confirmation in a rule that acts. Returns what was changed, by its number. */
export function applyLocal(db: DatabaseSync, accountId: string, change: Exclude<LocalContent, { kind: 'instructions' }>, authorization: string, now: number): AuditDetail {
  switch (change.kind) {
    case 'category': {
      const { message_id: id, category } = change.content.value;
      if (readSource(db, id)?.accountId !== accountId) throw new MailtrixError('not_found', 'no such message');
      categorize(db, 'chat', now, { id, accountId }, category);
      return { message: id };
    }
    case 'section': {
      const { subscription_id: id, section } = change.content.value;
      assignSection(db, 'chat', now, id, section);
      return { subscription: id };
    }
    case 'rule_add': {
      const valid = checkedRule(db, change.content.value);
      if (valid.match.account_id !== accountId) throw new MailtrixError('conflict', 'the rule is not for this account');
      assertRuleOfChat(db, accountId, valid.action);
      return { rule: addRule(db, 'chat', now, valid, isActing(valid.action) ? authorization : null) };
    }
    case 'rule_enable': case 'rule_disable': {
      const { id, action } = ruleOfChat(db, accountId, change.content.value.rule_id);
      const enables = change.kind === 'rule_enable';
      if (enables) assertRuleOfChat(db, accountId, action);
      setRuleEnabled(db, 'chat', now, id, enables, enables ? authorization : null);
      return { rule: id };
    }
    case 'rule_remove': {
      const { id } = ruleOfChat(db, accountId, change.content.value.rule_id);
      removeRule(db, 'chat', now, id);
      return { rule: id };
    }
  }
}
