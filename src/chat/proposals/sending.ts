import { setTimeout as delay } from 'node:timers/promises';
import { requestSending } from '../../app/requests.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { propose } from '../confirm.ts';
import type { ChatContext, Turn } from '../context.ts';
import { isWaitingForFiles } from '../drafting.ts';
import { hasOriginal } from '../preview-facts.ts';
import { currentDraft } from '../views.ts';

/** How often it is looked whether the files are here. Real time, because the fetch takes real time too. */
const LOOK_MS = 100;

/** Sends the current draft, or forwards it (plan 4B, section 6.11). */
export async function proposeSending(c: ChatContext, t: Turn): Promise<string | null> {
  const id = currentDraft(c.db, t)?.id;
  if (id === undefined) throw new MailtrixError('not_found', 'there is no draft in this chat; begin with /new, /reply or /forward');
  if (isWaitingForFiles(c.db, id)) await filesOf(c, t, id);
  if (isWaitingForFiles(c.db, id)) throw new MailtrixError('conflict', 'the attachments of the original are still being fetched; send /send again in a moment');
  return propose(c, t.conversationId, t.inboxId, (_, now) => {
    const draft = currentDraft(c.db, t);
    if (!draft) throw new MailtrixError('not_found', 'the draft was discarded');
    if (draft.attachmentsState === 'failed') throw new MailtrixError('conflict', `the attachments of the original could not be fetched (${draft.attachmentsError ?? 'unknown'}); try /attach original once more, or name some of them: /attach original 1`);
    const filed = requestSending({ db: c.db, now, actor: 'chat' }, draft);
    if ('refused' in filed) return { refused: filed.refused, about: 'Nothing is proposed: ', filed: [] };
    // At the lower level no text of a mail may be shown, so nobody could see here what they send.
    return { accountId: t.accountId, requests: [filed.request], draft: { id: draft.id, revision: draft.revision }, terminal: c.bot.content !== 'full' && hasOriginal(draft) };
  });
}

/** Waits until the fetch has ended, one way or the other, but not longer than the limit. */
async function filesOf(c: ChatContext, t: Turn, id: string): Promise<void> {
  c.ports.onWork();
  let isOver = false;
  const limit = c.sleep(LIMITS.chatAttachmentWaitMs).finally(() => { isOver = true; });
  limit.catch(() => {});
  while (!isOver && isWaitingForFiles(c.db, id)) {
    await delay(LOOK_MS, undefined, { signal: t.signal });
  }
}
