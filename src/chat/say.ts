import { createHash } from 'node:crypto';
import { LIMITS } from '../domain/contracts/limits.ts';
import { getConversation } from '../storage/chat-conversations.ts';
import type { ChatContext, Turn } from './context.ts';
import { answerParts } from './preview-parts.ts';
import { plainMessage, type ChatMessage } from './transport.ts';

/** A service that asks to wait has not taken the message. */
const TRIES = 3;
const RETRY_MS = 2_000;
const TOO_LONG = plainMessage('The answer is too long for a chat. Look at it at the terminal.');

/**
 * An answer about mail. It goes straight to the service and is not stored: the outbox never holds text of a mail. If it is
 * lost, the user asks again. True if all of it has arrived.
 */
export async function say(c: ChatContext, t: Pick<Turn, 'conversationId' | 'inboxId' | 'signal'>, message: ChatMessage): Promise<boolean> {
  const conversation = getConversation(c.db, t.conversationId);
  if (!conversation) return false;
  const chat = { id: conversation.chatId, type: conversation.chatType };
  // One message can get several answers, and the same one again after a crash.
  const name = `a-${c.bot.createdAt}-${t.inboxId}-${createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 12)}`;
  const parts = answerParts(message, c.bot.kind) ?? [TOO_LONG];
  for (const [index, part] of parts.entries()) {
    for (let left = TRIES; ; left -= 1) {
      // Names this part for good, so that Feishu does not show it twice.
      const outcome = await c.speaker.say(chat, part, `${name}-${index}`, t.signal);
      if (outcome.kind === 'sent') break;
      if (outcome.kind !== 'retry' || left <= 1 || (outcome.retryAfterMs ?? 0) > LIMITS.chatTurnMs) return false;
      await c.sleep(outcome.retryAfterMs ?? RETRY_MS);
    }
  }
  return true;
}
