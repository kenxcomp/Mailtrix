import type { DatabaseSync } from 'node:sqlite';
import { handleOf } from '../chat/handles.ts';
import { CHAT_TEXT, type ConfirmationResult } from '../domain/contracts/chat-names.ts';
import type { ApprovalState } from '../domain/contracts/writes.ts';
import type { RequestWithStatus } from '../storage/approvals.ts';
import { endConfirmation, finishConfirmation, rejectUndecided, requestsOf, type Confirmation } from '../storage/chat-confirmations.ts';
import { getConversation, setConversationDraft } from '../storage/chat-conversations.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import { getDraft } from '../storage/drafts.ts';

/** What is known of one request beside its state in the database. */
export interface Told { reason?: string; notes?: readonly string[] }

/** Not over yet: somebody works on it, or did and its claim still runs. */
export const isUnderWay = (state: ApprovalState): boolean => state === 'running';

/**
 * Stores how confirmed requests ended and queues the report, in one transaction of the caller. `interrupted`: this process did
 * not begin them, so what nobody has decided will not be done.
 */
export function finishRequests(db: DatabaseSync, c: Confirmation, now: number, told: ReadonlyMap<string, Told>, interrupted = false): void {
  rejectUndecided(db, c, interrupted ? 'interrupted' : 'changed', now);
  // Some can have been rejected at the start of the process, while the operation of another one was still open.
  const isCut = interrupted && db.prepare("SELECT 1 FROM audit_log WHERE event = 'approval.rejected' AND outcome = 'interrupted' AND approval_id IN (SELECT request_id FROM chat_confirmation_requests WHERE confirmation_id = ?)").get(c.id) !== undefined;
  const requests = requestsOf(db, c.id, now);
  const count = (state: ApprovalState) => requests.filter(({ status }) => status.state === state).length;
  const [done, unknown] = [count('done'), count('unknown')];
  const result: ConfirmationResult = done === requests.length ? 'done' : unknown > 0 ? 'unknown' : done > 0 ? 'partial' : 'failed';
  if (isCut) endConfirmation(db, c, 'interrupted', now); else finishConfirmation(db, c, result, now, { done, unknown, failed: requests.length - done - unknown });
  const conversation = getConversation(db, c.conversationId);
  // What is sent is no draft to work on any more, unless the user has gone on with it meanwhile.
  if (result === 'done' && c.draftId !== null && conversation?.draftId === c.draftId && getDraft(db, c.draftId)?.revision === c.draftRevision) setConversationDraft(db, c.conversationId, null);
  const nameOf = ({ request }: RequestWithStatus, index: number) => (conversation && request.target_message_id !== null ? handleOf(conversation.handles, request.target_message_id) : null) ?? `number ${index + 1}`;
  const lines = requests.flatMap((one, index) => {
    const { reason, notes = [] } = told.get(one.request.id) ?? {};
    if (requests.length > 1) return [`${nameOf(one, index)}: ${endOf(one, reason)}`, ...notes];
    return [...(one.status.state === 'done' && one.status.outcome === 'done' ? [] : [capital(endOf(one, reason))]), ...notes];
  });
  queueLine(db, c.conversationId, [isCut ? CHAT_TEXT.ended.interrupted : CHAT_TEXT.finished[result], ...lines].join('\n'), now, c.id);
}

/** By codes only: no text of a mail and no address. */
function endOf({ status: { state, outcome } }: RequestWithStatus, reason: string | undefined): string {
  if (state === 'done') return outcome === 'already_done' ? 'was so already' : 'done';
  if (state === 'unknown') return outcome === 'partial' ? 'only a part of it was done' : 'not known';
  if (reason !== undefined) return `not done: ${reason}`;
  return outcome === 'gone' ? 'not done: the message is not there any more' : outcome?.startsWith('failed:') ? `not done: ${outcome.slice('failed:'.length)}` : 'not done';
}
const capital = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
