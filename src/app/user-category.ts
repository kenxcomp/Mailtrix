import type { DatabaseSync } from 'node:sqlite';
import type { SourceMessage } from '../compose/source.ts';
import { CATEGORIES, type Category } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import { writeAudit, type AuditActor } from '../storage/audit.ts';
import { setUserCategory } from '../storage/triage-store.ts';

/** The user's own word about one message, only in Mailtrix (plan 4B, section 6.12). Inside a transaction of the caller. */
export function categorize(db: DatabaseSync, actor: AuditActor, now: number, { id, accountId }: Pick<SourceMessage, 'id' | 'accountId'>, category: Category | null): void {
  if (category !== null && !CATEGORIES.includes(category)) throw new MailtrixError('invalid_input', `the category must be one of: ${CATEGORIES.join(', ')}`);
  if (!setUserCategory(db, id, category)) throw new MailtrixError('conflict', 'this message was not sorted yet; try again in a moment');
  writeAudit(db, { at: now, actor, event: 'message.categorized', accountId, messageId: id, detail: { category } });
}
