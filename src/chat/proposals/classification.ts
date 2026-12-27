import type { ChatProposalInput, ConfirmationContent } from '../../domain/contracts/chat-schemas.ts';
import { NO_SECTION } from '../../domain/contracts/settings.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { listSections } from '../../storage/section-store.ts';
import { storedCategory } from '../../storage/subjects.ts';
import { propose } from '../confirm.ts';
import type { ChatContext, Turn } from '../context.ts';
import { replacedNow } from '../local-changes.ts';
import { messageOf } from '../targets.ts';

/** The user's own category of one message. */
export function proposeCategory(c: ChatContext, t: Turn, { mail, category }: Extract<ChatProposalInput, { action: 'category' }>): Promise<string | null> {
  return propose(c, t.conversationId, t.inboxId, () => {
    const id = messageOf(c.db, t, mail);
    const { category: found, own } = storedCategory(c.db, id);
    if (found === null && own === null) throw new MailtrixError('conflict', 'this message was not sorted yet; try again in a moment');
    const value: ConfirmationContent<'category'>['value'] = { message_id: id, category: category === 'reset' ? null : category };
    return { accountId: t.accountId, local: { kind: 'category', content: { value, replaces: replacedNow(c.db, c.home, { kind: 'category', value }) } } };
  });
}

/** Where the mail of the message's subscription stands in the digest: all of it, not only this message. */
export function proposeSection(c: ChatContext, t: Turn, { mail, section }: Extract<ChatProposalInput, { action: 'section' }>): Promise<string | null> {
  return propose(c, t.conversationId, t.inboxId, () => {
    const id = messageOf(c.db, t, mail);
    const row = c.db.prepare('SELECT subscription_id FROM digest_entries WHERE message_id = ?').get(id);
    if (!row) throw new MailtrixError('invalid_input', 'this message belongs to no subscription, so it has no digest section');
    const wanted = section === NO_SECTION ? null : section;
    const known = listSections(c.db);
    if (wanted !== null && !known.some((one) => one.id === wanted)) throw new MailtrixError('not_found', known.length === 0 ? 'there are no digest sections yet' : `no such section; there are: ${known.map((one) => one.id).join(', ')}`);
    const value = { subscription_id: Number(row['subscription_id']), section: wanted };
    return { accountId: t.accountId, local: { kind: 'section', content: { value, replaces: replacedNow(c.db, c.home, { kind: 'section', value }) } } };
  });
}
