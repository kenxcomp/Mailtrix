import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import { writeAudit } from '../storage/audit.ts';
import { bumpRulebook, insertRule } from '../storage/rulebook.ts';
import { listSections } from '../storage/section-store.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import { rowId, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validPreference, validRule } from './validation.ts';

export function rulebookService({ db, now }: ServiceContext): Pick<Services, 'rules' | 'preferences'> {
  /** Every change bumps the version and is audited, in the transaction of the change. */
  const change = (action: string, fn: () => number): string => String(immediateBlocking(db, () => {
    const id = fn();
    bumpRulebook(db);
    writeAudit(db, { at: now(), actor: 'cli', event: 'rulebook.changed', detail: { action, id } });
    return id;
  }));

  return {
    rules: {
      add(input) {
        const rule = validRule(input);
        return change('rule.add', () => {
          const section = rule.action.digest_section;
          if (section !== undefined && !listSections(db).some(({ id }) => id === section)) throw new MailtrixError('invalid_input', 'the rule names a digest section that does not exist');
          return insertRule(db, rule);
        });
      },
      addConfirmed: async () => notImplemented('acting rules'),
      enableConfirmed: async () => notImplemented('acting rules'),
      setEnabled(id, enabled) {
        const row = rowId(id, 'rule');
        change(enabled ? 'rule.enable' : 'rule.disable', () => mustChange(db, 'UPDATE rules SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, row], 'rule', row));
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

function mustChange(db: DatabaseSync, sql: string, values: number[], what: string, id: number): number {
  if (db.prepare(sql).run(...values).changes === 0) throw new MailtrixError('not_found', `no such ${what}`);
  return id;
}
