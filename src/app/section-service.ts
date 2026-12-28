import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import { NO_SECTION } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { writeAudit, type AuditActor } from '../storage/audit.ts';
import { listSections, rulesUsing } from '../storage/section-store.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import { rowId, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validSection, validSectionTitle } from './validation.ts';

const audit = (db: DatabaseSync, actor: AuditActor, at: number, action: string, detail: Record<string, string | null>): number => writeAudit(db, { at, actor, event: 'digest.changed', detail: { action, ...detail } });
const missing = () => new MailtrixError('not_found', 'no such section');
const hasSection = (db: DatabaseSync, id: string): boolean => db.prepare('SELECT 1 FROM digest_sections WHERE id = ?').get(id) !== undefined;

/** Where the mail of a subscription stands in the digest; null: nowhere of its own. Inside a transaction of the caller. */
export function assignSection(db: DatabaseSync, actor: AuditActor, now: number, subscriptionId: number, sectionId: string | null): void {
  if (sectionId !== null && !hasSection(db, sectionId)) throw missing();
  if (db.prepare('UPDATE subscriptions SET section_id = ? WHERE id = ?').run(sectionId, subscriptionId).changes === 0) throw new MailtrixError('not_found', 'no such subscription');
  audit(db, actor, now, 'subscription.assign', { subscription: String(subscriptionId), section: sectionId });
}

export function sectionService({ db, now }: ServiceContext): Services['sections'] {
  const change = (action: string, detail: Record<string, string | null>, fn: () => void): void => immediateBlocking(db, () => {
    fn();
    audit(db, 'cli', now(), action, detail);
  });
  const exists = (id: string) => hasSection(db, id);

  return {
    add(input) {
      const { id, title, position } = validSection(input);
      change('section.add', { section: id }, () => {
        if (exists(id)) throw new MailtrixError('conflict', 'a section with this id already exists');
        const { n, last } = db.prepare('SELECT count(*) AS n, coalesce(max(position), 0) AS last FROM digest_sections').get() as { n: number; last: number };
        if (n >= LIMITS.digestSectionsMax) throw new MailtrixError('invalid_input', `there can be at most ${LIMITS.digestSectionsMax} sections`);
        db.prepare('INSERT INTO digest_sections (id, title, position) VALUES (?, ?, ?)').run(id, title, position ?? last + 1);
      });
    },
    list: () => listSections(db),
    rename(id, title) {
      const valid = validSectionTitle(title);
      change('section.rename', { section: id }, () => {
        if (db.prepare('UPDATE digest_sections SET title = ? WHERE id = ?').run(valid, id).changes === 0) throw missing();
      });
    },
    remove(id) {
      change('section.remove', { section: id }, () => {
        if (!exists(id)) throw missing();
        if (rulesUsing(db, id) > 0) throw new MailtrixError('conflict', 'a rule uses this section; remove the rule first');
        db.prepare('DELETE FROM digest_sections WHERE id = ?').run(id);
      });
    },
    assign(subscriptionId, sectionId) {
      if (sectionId === NO_SECTION) throw new MailtrixError('invalid_input', `"${NO_SECTION}" is not a section`);
      const row = rowId(subscriptionId, 'subscription');
      immediateBlocking(db, () => assignSection(db, 'cli', now(), row, sectionId));
    },
  };
}
