import { LIMITS } from '../domain/contracts/limits.ts';
import { getBot } from '../storage/chat-bots.ts';
import { getConfirmation } from '../storage/chat-confirmations.ts';
import { getConversation } from '../storage/chat-conversations.ts';
import { claimLine, dueLines, endLine, postponeLine, type OutboxRow } from '../storage/chat-outbox.ts';
import type { ChatContext } from './context.ts';
import { answerParts } from './preview-parts.ts';
import type { SendOutcome } from './transport.ts';
import { own } from './views.ts';

const RETRY_MS = 5_000;

/** Says what waits, oldest first. Each line is stored, so that a report about confirmed work arrives also after a crash (plan 4B, section 6.8, step 6). */
export async function deliverLines(c: ChatContext): Promise<void> {
  for (let lines = dueLines(c.db, c.bot.id, c.now()); lines.length > 0; lines = dueLines(c.db, c.bot.id, c.now())) {
    // The conversations do not wait for each other: the pace is that of each chat.
    await Promise.all(lines.map((line) => deliver(c, line)));
    c.stop.throwIfAborted();
  }
}

async function deliver(c: ChatContext, line: OutboxRow): Promise<void> {
  const { db, writer } = c;
  const isMine = await writer.runShared(() => {
    if (!claimLine(db, line.id)) return false;
    if (isListed(c, line) && c.now() - line.createdAt < LIMITS.chatOutboxKeepMs) return true;
    endLine(db, line.id, 'failed');
    return false;
  });
  if (!isMine) return;
  const outcome = await send(c, line);
  if (outcome.kind === 'sent') {
    if (line.confirmationId !== null && getConfirmation(db, line.confirmationId)?.state === 'finished') await c.reach('chat.reported');
    await writer.runShared(() => { endLine(db, line.id, 'sent'); });
    return;
  }
  const attempts = line.attempts + 1;
  // Without a clear answer it may arrive twice at Telegram. That is better than a report that never comes.
  const isOver = outcome.kind === 'rejected' || attempts >= LIMITS.chatOutboxAttempts;
  const waitMs = Math.max(RETRY_MS * 2 ** (attempts - 1), outcome.kind === 'retry' ? outcome.retryAfterMs ?? 0 : 0);
  await writer.runShared(() => { if (isOver) endLine(db, line.id, 'failed'); else postponeLine(db, line.id, c.now() + waitMs); });
}

/** Somebody who was taken off the lists hears nothing more. */
function isListed({ db, bot }: ChatContext, { conversationId }: OutboxRow): boolean {
  const current = getBot(db, bot.id);
  const conversation = getConversation(db, conversationId);
  return current !== null && conversation !== null && current.userIds.includes(conversation.userId) && current.chatIds.includes(conversation.chatId);
}

async function send(c: ChatContext, { id, createdAt, chatId, chatType, text }: OutboxRow): Promise<SendOutcome> {
  let outcome: SendOutcome = { kind: 'rejected', code: 'message_too_large' };
  for (const [index, part] of (answerParts([own(text)], c.bot.kind) ?? []).entries()) {
    // Names the line for good, also after a new start.
    outcome = await c.speaker.say({ id: chatId, type: chatType }, part, `o-${c.bot.createdAt}-${createdAt}-${id}-${index}`, c.stop);
    if (outcome.kind !== 'sent') return outcome;
  }
  return outcome;
}
