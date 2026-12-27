import { createHash } from 'node:crypto';
import { getConversation } from '../storage/chat-conversations.ts';
import { arrives } from './arrives.ts';
import type { ChatContext, Turn } from './context.ts';
import { answerParts } from './preview-parts.ts';
import { assertCurrent, isListed } from './standing.ts';
import { plainMessage, type ChatMessage } from './transport.ts';

const TRIES = 3;
const TOO_LONG = plainMessage('The answer is too long for a chat. Look at it at the terminal.');

/**
 * An answer about mail. It goes straight to the service and is not stored: the outbox never holds text of a mail. If it is
 * lost, the user asks again. True if all of it has arrived. Throws `BotChanged` if the settings changed since it was made: a
 * lower content level must not get it, and somebody who was taken off the lists gets nothing.
 */
export async function say(c: ChatContext, t: Pick<Turn, 'conversationId' | 'inboxId' | 'signal'>, message: ChatMessage): Promise<boolean> {
  const conversation = getConversation(c.db, t.conversationId);
  if (!conversation) return false;
  const chat = { id: conversation.chatId, type: conversation.chatType };
  // One message can get several answers, and the same one again after a crash.
  const name = `a-${c.bot.createdAt}-${t.inboxId}-${createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 12)}`;
  const parts = answerParts(message, c.bot.kind) ?? [TOO_LONG];
  const isWanted = () => { assertCurrent(c); return isListed(c, t.conversationId); };
  for (const [index, part] of parts.entries()) {
    if (!isWanted()) return false;
    // Names this part for good, so that Feishu does not show it twice.
    if (!await arrives(c, chat, part, { id: `${name}-${index}`, signal: t.signal, tries: TRIES, isWanted })) return false;
  }
  return true;
}
