import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { intactContent } from '../approval/content.ts';
import { areFilesIntact } from '../approval/files.ts';
import { CHAT_TEXT, type ConfirmationEndReason, type ConfirmationKind } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { rejectRequest, type StoredRequest } from '../storage/approvals.ts';
import { endConfirmation, getConfirmation, insertConfirmation, openConfirmation, requestsOf, showConfirmation, stands, type Confirmation } from '../storage/chat-confirmations.ts';
import { getConversation, type Conversation } from '../storage/chat-conversations.ts';
import { finishMessage, type InboxRow } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import { arrives } from './arrives.ts';
import type { ChatContext, Showing } from './context.ts';
import { codeOf, contentHash, decideWith, filesIn, previewHash, type Decision } from './decide.ts';
import { renderPreview, type Asked } from './preview-facts.ts';
import { BotChanged } from './inbound.ts';
import { isCodeAdmitted } from './standing.ts';
import type { ChatMessage } from './transport.ts';

/** A user who answers at once can be faster than the answer of the service to the last part. Real time, so it ends for sure. */
const ANSWER_GRACE_MS = 1_000;
const TRIES = 4;

/** What to confirm. `terminal`: a chat may not show it. `draft`: its revision is a part of what the user confirms. */
export type Proposal = Asked & { draft?: { id: string; revision: number }; terminal?: boolean };
/** `refused`: requests that were filed and are not wanted any more, because one of them was refused. The answer says why. */
export type Proposed = Proposal | { refused: MailtrixError; about: string; filed: readonly StoredRequest[] };

/**
 * Shows a preview and lets the user's code count once all of it has arrived (plan 4B, section 6.8, steps 1 and 2). `make` files
 * the requests inside the transaction, for the conversation as it is then. Resolves with what to say if there is no preview.
 */
export async function propose(c: ChatContext, conversationId: number, inboxId: number, make: (conversation: Conversation, now: number) => Proposed): Promise<string | null> {
  const made = await c.writer.runShared(() => prepare(c, conversationId, inboxId, make));
  if (typeof made === 'string') return made;
  const showing: Showing = { isLast: false, done: Promise.resolve() };
  showing.done = show(c, made.confirmation, made.parts, showing).finally(() => { if (c.showing.get(conversationId) === showing) c.showing.delete(conversationId); });
  c.showing.set(conversationId, showing);
  await showing.done;
  return null;
}

function prepare(c: ChatContext, conversationId: number, inboxId: number, make: (conversation: Conversation, now: number) => Proposed): { confirmation: Confirmation; parts: ChatMessage[] } | string {
  const { db, bot } = c;
  const now = c.now();
  const conversation = getConversation(db, conversationId);
  if (!conversation) throw new BotChanged();
  const made = make(conversation, now);
  if ('refused' in made) {
    for (const request of made.filed) rejectRequest(db, 'chat', request, now, 'changed');
    return `${made.about}${made.refused.safeMessage}`;
  }
  const older = openConfirmation(db, conversationId);
  if (older) endConfirmation(db, older, 'superseded', now);
  const id = randomUUID();
  const content = 'requests' in made ? { requests: made.requests.map(({ id: request, payload_sha256 }) => ({ id: request, payload_sha256 })) } : made.local.content;
  const kind: ConfirmationKind = 'local' in made ? made.local.kind : made.requests.length > 1 ? 'batch' : 'request';
  const sha256 = contentHash(kind, id, made.accountId, content);
  const { message, parts } = renderPreview(db, c.home, made, { kind: bot.kind, codeLine: CHAT_TEXT.codeLine(codeOf(sha256), conversation.chatType) });
  const confirmation = insertConfirmation(db, {
    id, conversationId, accountId: made.accountId, botRevision: bot.revision, kind, contentJson: JSON.stringify(content), sha256, previewSha256: previewHash(message),
    draftId: made.draft?.id ?? null, draftRevision: made.draft?.revision ?? null, requestIds: 'requests' in made ? made.requests.map((request) => request.id) : [],
  }, now);
  if (parts === null || made.terminal) {
    endConfirmation(db, confirmation, 'terminal', now);
    return 'local' in made ? `${CHAT_TEXT.ended.terminal}\n${COMMANDS[made.local.kind === 'instructions' ? 'instructions' : 'other']}` : CHAT_TEXT.ended.terminal;
  }
  // From here on the message is dealt with: after a crash the user asks again, and nothing is shown twice.
  finishMessage(db, inboxId);
  return { confirmation, parts };
}
const COMMANDS = { instructions: 'This one is not in that list. Change the text with: mailtrix instructions edit', other: 'This one is not in that list. Make the change with a command of mailtrix.' };

async function show(c: ChatContext, confirmation: Confirmation, parts: readonly ChatMessage[], showing: Showing): Promise<void> {
  // Also under changed settings: what was being shown has to end.
  const { db, plainWriter } = c;
  const isWanted = () => getConfirmation(db, confirmation.id)?.state === 'preparing' && stands(db, confirmation.id);
  const chat = { id: confirmation.chatId, type: confirmation.chatType };
  await c.reach('chat.proposed');
  for (const [index, part] of parts.entries()) {
    if (!isWanted()) break;
    showing.isLast = index === parts.length - 1;
    // Without a clear answer nobody knows what the user sees, so the code is worth nothing.
    if (!await arrives(c, chat, part, { id: `${confirmation.id}-${index + 1}`, signal: c.stop, tries: TRIES, isWanted })) {
      await plainWriter.runShared(() => {
        const now = c.now();
        const current = getConfirmation(db, confirmation.id);
        if (current?.state !== 'preparing') return;
        endConfirmation(db, current, 'not_shown', now);
        queueLine(db, current.conversationId, CHAT_TEXT.ended.not_shown, now, current.id);
      });
      c.onLine();
      return;
    }
    await c.reach('chat.part_sent');
  }
  const isShown = await plainWriter.runShared(() => {
    const now = c.now();
    const current = getConfirmation(db, confirmation.id);
    if (current?.state !== 'preparing') return false;
    if (!stands(db, current.id)) { endConfirmation(db, current, 'revoked', now); return false; }
    showConfirmation(db, current, parts.length, now);
    return true;
  });
  if (isShown) await c.reach('chat.shown');
}

/** Deals with a message that is a code. Returns the confirmation whose work has to be carried out now. */
export async function answerCode(c: ChatContext, row: Pick<InboxRow, 'id' | 'conversationId' | 'sentAt'>, code: string): Promise<Decision> {
  const { db } = c;
  const { id: inboxId, conversationId } = row;
  const showing = c.showing.get(conversationId);
  if (showing?.isLast) await Promise.race([showing.done.catch(() => {}), delay(ANSWER_GRACE_MS)]);
  await c.reach('chat.before_decision');
  const open = openConfirmation(db, conversationId);
  const areIntact = open !== null && open.accountId !== null && requestsOf(db, open.id, c.now()).every(({ request }) => { const content = intactContent(request); return content !== null && areFilesIntact(c.home, filesIn(content)); });
  const decision = await decideWith((fn) => c.plainWriter.runShared(fn), () => {
    if (!isCodeAdmitted(c, row)) return null;
    const conversation = getConversation(db, conversationId);
    if (!conversation) throw new BotChanged();
    return { db, home: c.home, bot: c.bot, conversation, inboxId, code, now: c.now() };
  }, areIntact ? open.id : null);
  c.onLine();
  await c.reach('chat.decided');
  // A change inside of Mailtrix is made with the decision itself.
  if (decision === null && open !== null && getConfirmation(db, open.id)?.state === 'finished') await c.reach('chat.finished');
  return decision;
}

/** Ends what is open, for a word of the user or a change of what it is about. In a transaction of the caller. False if there was nothing. */
export function endOpen(c: Pick<ChatContext, 'db'>, conversationId: number, reason: ConfirmationEndReason, now: number): boolean {
  const open = openConfirmation(c.db, conversationId);
  if (open) endConfirmation(c.db, open, reason, now);
  return open !== null;
}
