import { randomUUID } from 'node:crypto';
import { quotedLine } from '../approval/preview.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { StoredRule } from '../storage/rulebook.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import { isActing } from '../triage/rule-engine.ts';
import { confirmed } from './confirmation.ts';
import { addRule, changeRulebook, checkedRule, findRule, mustChange, removeRule, setRuleEnabled } from './rulebook-changes.ts';
import { rowId, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validPreference, type ValidRule } from './validation.ts';

export function rulebookService({ db, now }: ServiceContext): Pick<Services, 'rules' | 'preferences'> {
  const change = (action: string, fn: () => number): string => String(immediateBlocking(db, () => changeRulebook(db, 'cli', now(), action, fn)));
  const rule = (id: number): StoredRule => findRule(db, id);
  const insert = (valid: ValidRule, authorization: string | null) => String(immediateBlocking(db, () => addRule(db, 'cli', now(), valid, authorization)));

  return {
    rules: {
      add(input) {
        const valid = checkedRule(db, input);
        if (isActing(valid.action)) throw needsTerminal();
        return insert(valid, null);
      },
      async addConfirmed(input, confirm) {
        const valid = checkedRule(db, input);
        if (!isActing(valid.action)) return insert(valid, null);
        await confirmed(confirm, valid.name, question(valid));
        return insert(valid, randomUUID());
      },
      setEnabled(id, enabled) {
        const row = rowId(id, 'rule');
        immediateBlocking(db, () => {
          if (enabled && isActing(rule(row).action)) throw needsTerminal();
          setRuleEnabled(db, 'cli', now(), row, enabled);
        });
      },
      async enableConfirmed(id, confirm) {
        const seen = rule(rowId(id, 'rule'));
        if (isActing(seen.action)) await confirmed(confirm, seen.name, question(seen));
        immediateBlocking(db, () => {
          // What the user confirmed is what gets the permission.
          if (question(rule(seen.id)) !== question(seen)) throw new MailtrixError('conflict', 'the rule changed meanwhile');
          setRuleEnabled(db, 'cli', now(), seen.id, true, randomUUID());
        });
      },
      remove(id) {
        const row = rowId(id, 'rule');
        immediateBlocking(db, () => removeRule(db, 'cli', now(), row));
      },
    },
    preferences: {
      add(text) {
        const valid = validPreference(text);
        return change('preference.add', () => {
          if (Number(db.prepare('SELECT count(*) AS n FROM preferences').get()?.['n']) >= LIMITS.preferenceMaxRows) {
            throw new MailtrixError('invalid_input', `there can be at most ${LIMITS.preferenceMaxRows} preferences`);
          }
          return Number(db.prepare('INSERT INTO preferences (text) VALUES (?)').run(valid).lastInsertRowid);
        });
      },
      remove(id) {
        const row = rowId(id, 'preference');
        change('preference.remove', () => mustChange(db, 'DELETE FROM preferences WHERE id = ?', [row], 'preference', row));
      },
    },
  };
}

/** Also said in a chat. */
export const ACTS_BY_ITSELF = 'This rule will act on new mail by itself, without asking again.';
const needsTerminal = () => new MailtrixError('invalid_input', 'a rule that acts on mail needs your confirmation at a terminal');

/** The rule as it is stored. A rule can come from an agent or a file, so its text cannot shape the question. */
function question({ name, match, action }: Pick<ValidRule, 'name' | 'match' | 'action'>): string {
  return [
    ACTS_BY_ITSELF, 'Name:', quotedLine(name), 'For mail with:', quotedLine(JSON.stringify(match)), 'It will do:', quotedLine(JSON.stringify(action)),
    'Type the name of the rule to confirm: ',
  ].join('\n');
}
