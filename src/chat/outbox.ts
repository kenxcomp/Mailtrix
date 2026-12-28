import { LIMITS } from '../domain/contracts/limits.ts';
import { getConfirmation } from '../storage/chat-confirmations.ts';
import { claimLine, dueLines, endLine, postponeLine, returnLine, type OutboxRow } from '../storage/chat-outbox.ts';
import type { ChatContext } from './context.ts';
import { answerParts } from './preview-parts.ts';
import { isListed, maySpeak } from './standing.ts';
import type { SendOutcome } from './transport.ts';
import { own } from './views.ts';

const RETRY_MS = 5_000;

/** Says what waits, oldest first. Each line is stored, so that a report about confirmed work arrives also after a crash (plan 4B, section 6.8, step 6). While the bot may not speak they stay. */
export async function deliverLines(c: ChatContext): Promise<void> {
  const due = () => (maySpeak(c) ? dueLines(c.db, c.bot.id, c.now()) : []);
  for (let lines = due(); lines.length > 0; lines = due()) {
    // The conversations do not wait for each other: the pace is that of each chat.
    await Promise.all(lines.map((line) => deliver(c, line)));
    c.stop.throwIfAborted();
  }
}

async function deliver(c: ChatContext, line: OutboxRow): Promise<void> {
  // Also under changed settings: a line is booked whatever becomes of it, and the lists are asked by itself.
  const { db, plainWriter } = c;
  const isMine = await plainWriter.runShared(() => {
    if (!maySpeak(c) || !claimLine(db, line.id)) return false;
    if (isListed(c, line.conversationId) && c.now() - line.createdAt < LIMITS.chatOutboxKeepMs) return true;
    endLine(db, line.id, 'failed');
    return false;
  });
  if (!isMine) return;
  const outcome = await send(c, line);
  if (outcome.kind === 'sent') {
    if (line.confirmationId !== null && getConfirmation(db, line.confirmationId)?.state === 'finished') await c.reach('chat.reported');
    await plainWriter.runShared(() => { endLine(db, line.id, 'sent'); });
    return;
  }
  if (outcome.kind === 'unwanted') {
    // Nobody has tried to send it. It waits for a bot that is silent, and is over for somebody who was taken off.
    await plainWriter.runShared(() => { if (maySpeak(c) && !isListed(c, line.conversationId)) endLine(db, line.id, 'failed'); else returnLine(db, line.id, c.now() + RETRY_MS); });
    return;
  }
  const attempts = line.attempts + 1;
  // Without a clear answer it may arrive twice at Telegram. That is better than a report that never comes.
  const isOver = attempts >= LIMITS.chatOutboxAttempts || outcome.kind === 'rejected';
  const waitMs = Math.max(RETRY_MS * 2 ** (attempts - 1), outcome.kind === 'retry' ? outcome.retryAfterMs ?? 0 : 0);
  await plainWriter.runShared(() => { if (isOver) endLine(db, line.id, 'failed'); else postponeLine(db, line.id, c.now() + waitMs); });
}

/** Before each part leaves, the bot and the lists are asked again. */
async function send(c: ChatContext, { id, conversationId, createdAt, chatId, chatType, text }: OutboxRow): Promise<SendOutcome> {
  let outcome: SendOutcome = { kind: 'rejected', code: 'message_too_large' };
  for (const [index, part] of (answerParts([own(text)], c.bot.kind) ?? []).entries()) {
    // Names the line for good, also after a new start.
    outcome = await c.speaker.say({ id: chatId, type: chatType }, part, `o-${c.bot.createdAt}-${createdAt}-${id}-${index}`, c.stop, () => maySpeak(c) && isListed(c, conversationId));
    if (outcome.kind !== 'sent') return outcome;
  }
  return outcome;
}
