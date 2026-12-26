import { LIMITS } from '../domain/contracts/limits.ts';
import { NO_SECTION } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { writeAudit } from '../storage/audit.ts';
import { listSections, rulesUsing } from '../storage/section-store.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import { rowId, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validSection, validSectionTitle } from './validation.ts';

export function sectionService({ db, now }: ServiceContext): Services['sections'] {
  const change = (action: string, detail: Record<string, string | null>, fn: () => void): void => immediateBlocking(db, () => {
    fn();
    writeAudit(db, { at: now(), actor: 'cli', event: 'digest.changed', detail: { action, ...detail } });
  });
  const missing = () => new MailtrixError('not_found', 'no such section');
  const exists = (id: string) => db.prepare('SELECT 1 FROM digest_sections WHERE id = ?').get(id) !== undefined;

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
      change('subscription.assign', { subscription: subscriptionId, section: sectionId }, () => {
        if (sectionId !== null && !exists(sectionId)) throw missing();
        if (db.prepare('UPDATE subscriptions SET section_id = ? WHERE id = ?').run(sectionId, row).changes === 0) throw new MailtrixError('not_found', 'no such subscription');
      });
    },
  };
}
