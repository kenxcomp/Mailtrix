import { requestAction, type MailWish } from '../../app/requests.ts';
import type { ChatProposalInput } from '../../domain/contracts/chat-schemas.ts';
import { NEEDED_POLICY, policyCovers } from '../../domain/contracts/writes.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { getAccount } from '../../storage/accounts.ts';
import type { StoredRequest } from '../../storage/approvals.ts';
import { readTransaction } from '../../storage/transaction.ts';
import { readWriteSettings } from '../../storage/write-settings.ts';
import { propose, type Proposed } from '../confirm.ts';
import type { ChatContext, Turn } from '../context.ts';
import { messageOf, sourceOf } from '../targets.ts';

type MailProposal = Extract<ChatProposalInput, { action: 'archive' | 'delete' | 'label' | 'move' }>;

/** Archive, label or move 1 to 10 messages, or delete exactly one (plan 4B, sections 6.12 and 6.13). */
export async function proposeMail(c: ChatContext, t: Turn, wish: MailProposal): Promise<string | null> {
  const handles = typeof wish.mail === 'string' ? [wish.mail] : [...new Set(wish.mail)];
  const change = await exact(c, t, handles, wish);
  return propose(c, t.conversationId, t.inboxId, (_, now): Proposed => {
    const filed: StoredRequest[] = [];
    for (const handle of handles) {
      try {
        const answer = requestAction({ db: c.db, now, actor: 'chat' }, sourceOf(c.db, t, handle), change);
        if ('refused' in answer) return { refused: answer.refused, about: aboutOf(handles, handle), filed };
        filed.push(answer.request);
      } catch (error) {
        if (!(error instanceof MailtrixError)) throw error;
        return { refused: error, about: aboutOf(handles, handle), filed };
      }
    }
    return { accountId: t.accountId, requests: filed };
  });
}
const aboutOf = (handles: readonly string[], handle: string): string => (handles.length === 1 ? 'Nothing is proposed: ' : `Nothing is proposed, because of ${handle}: `);

/** The folder with the name that the server gives it. Where the request will be refused anyway, the server is not asked. */
async function exact(c: ChatContext, t: Turn, handles: readonly string[], wish: MailProposal): Promise<MailWish> {
  if (wish.action === 'archive') return { action: 'archive' };
  if (wish.action === 'delete') return { action: 'delete', permanent: wish.permanent ?? false };
  if (wish.action === 'label') return { action: 'label', label: wish.label };
  const isPossible = readTransaction(c.db, () => {
    for (const handle of handles) messageOf(c.db, t, handle);
    return getAccount(c.db, t.accountId)?.provider === 'imap' && policyCovers(readWriteSettings(c.db, t.accountId).policy, NEEDED_POLICY.move);
  });
  return { action: 'move', folder: isPossible ? await c.ports.findFolder(t.accountId, wish.folder, t.signal) : wish.folder };
}
