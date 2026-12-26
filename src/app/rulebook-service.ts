import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { quotedLine } from '../approval/preview.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { endWorkOfWithdrawnRules } from '../storage/operations.ts';
import { authorizeRule, bumpRulebook, insertRule, loadRulebook, type StoredRule } from '../storage/rulebook.ts';
import { listSections } from '../storage/section-store.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import { isActing } from '../triage/rule-engine.ts';
import { confirmed } from './confirmation.ts';
import { required, rowId, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validPreference, validRule, type ValidRule } from './validation.ts';

export function rulebookService({ db, now }: ServiceContext): Pick<Services, 'rules' | 'preferences'> {
  /** Every change bumps the version and is audited, in the transaction of the change. It also ends the work of a rule that lost its permission. */
  const change = (action: string, fn: () => number): string => String(immediateBlocking(db, () => {
    const id = fn();
    bumpRulebook(db);
    writeAudit(db, { at: now(), actor: 'cli', event: 'rulebook.changed', detail: { action, id } });
    endWorkOfWithdrawnRules(db, 'cli', now(), { running: true });
    return id;
  }));
  const rule = (id: number): StoredRule => required(loadRulebook(db).rules.find((r) => r.id === id) ?? null, 'rule');
  const enable = (id: number, enabled: boolean) => mustChange(db, 'UPDATE rules SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id], 'rule', id);

  const checked = (input: ValidRule): ValidRule => validRule(input, (id) => getAccount(db, id)?.provider ?? null);
  const insert = (valid: ValidRule, authorization: string | null) => change('rule.add', () => {
    const section = valid.action.digest_section;
    if (section !== undefined && !listSections(db).some(({ id }) => id === section)) throw new MailtrixError('invalid_input', 'the rule names a digest section that does not exist');
    const id = insertRule(db, valid);
    if (authorization !== null) authorizeRule(db, id, authorization);
    return id;
  });

  return {
    rules: {
      add(input) {
        const valid = checked(input);
        if (isActing(valid.action)) throw needsTerminal();
        return insert(valid, null);
      },
      async addConfirmed(input, confirm) {
        const valid = checked(input);
        if (!isActing(valid.action)) return insert(valid, null);
        await confirmed(confirm, valid.name, question(valid));
        return insert(valid, randomUUID());
      },
      setEnabled(id, enabled) {
        const row = rowId(id, 'rule');
        change(enabled ? 'rule.enable' : 'rule.disable', () => {
          if (enabled && isActing(rule(row).action)) throw needsTerminal();
          return enable(row, enabled);
        });
      },
      async enableConfirmed(id, confirm) {
        const seen = rule(rowId(id, 'rule'));
        if (isActing(seen.action)) await confirmed(confirm, seen.name, question(seen));
        change('rule.enable', () => {
          // What the user confirmed is what gets the permission.
          if (question(rule(seen.id)) !== question(seen)) throw new MailtrixError('conflict', 'the rule changed meanwhile');
          enable(seen.id, true);
          if (isActing(seen.action)) authorizeRule(db, seen.id, randomUUID());
          return seen.id;
        });
      },
      remove(id) {
        const row = rowId(id, 'rule');
        change('rule.remove', () => mustChange(db, 'DELETE FROM rules WHERE id = ?', [row], 'rule', row));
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

const needsTerminal = () => new MailtrixError('invalid_input', 'a rule that acts on mail needs your confirmation at a terminal');

/** The rule as it is stored. A rule can come from an agent or a file, so its text cannot shape the question. */
function question({ name, match, action }: Pick<ValidRule, 'name' | 'match' | 'action'>): string {
  return [
    'This rule will act on new mail by itself, without asking again.', 'Name:', quotedLine(name), 'For mail with:', quotedLine(JSON.stringify(match)), 'It will do:', quotedLine(JSON.stringify(action)),
    'Type the name of the rule to confirm: ',
  ].join('\n');
}

function mustChange(db: DatabaseSync, sql: string, values: number[], what: string, id: number): number {
  if (db.prepare(sql).run(...values).changes === 0) throw new MailtrixError('not_found', `no such ${what}`);
  return id;
}
