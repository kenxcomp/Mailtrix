import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import { getBot, type BotRow } from '../storage/chat-bots.ts';
import { getConversation } from '../storage/chat-conversations.ts';
import { finishMessage, type InboxRow } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { admit } from './allowlist.ts';
import type { ChatContext } from './context.ts';
import { BotChanged } from './inbound.ts';

/**
 * Whether a bot may still do something for somebody. A message was let in once, but it can wait or be worked on for long, and
 * the lists or the content level can change meanwhile (invariant I-32). So this is asked again before everything that counts.
 */
type Standing = Pick<ChatContext, 'db' | 'bot'>;

/** Throws once the settings are not those of this worker any more. The next one deals with the message under the new ones. */
export function assertCurrent({ db, bot }: Standing): BotRow {
  const current = getBot(db, bot.id);
  // One that was removed and set up again can have the same revision.
  if (current?.revision !== bot.revision || current.createdAt !== bot.createdAt) throw new BotChanged();
  return current;
}

/** Somebody who was taken off the lists hears nothing more. */
export function isListed({ db, bot }: Standing, conversationId: number): boolean {
  const current = getBot(db, bot.id);
  const conversation = getConversation(db, conversationId);
  return current !== null && conversation !== null && current.userIds.includes(conversation.userId) && current.chatIds.includes(conversation.chatId);
}

/** The rule for a message that came in, once more in the transaction that starts it. If it is not admitted now, it is dealt with. */
export function isAdmitted(c: ChatContext, { id, conversationId, sentAt }: Pick<InboxRow, 'id' | 'conversationId' | 'sentAt'>): boolean {
  const { db } = c;
  const bot = assertCurrent(c);
  const conversation = getConversation(db, conversationId);
  if (!conversation) throw new BotChanged();
  const now = c.now();
  const admission = admit({ isPerson: true, userId: conversation.userId, chatId: conversation.chatId, sentAt }, bot, now);
  if (admission === 'admitted') return true;
  finishMessage(db, id);
  if (admission === 'old') queueLine(db, conversationId, CHAT_TEXT.oldMessages(1), now);
  return false;
}

/** The models of an account. Nothing goes to them under settings that have changed, also not when a question is repeated. */
export function modelOf(c: ChatContext, accountId: string): Pick<LlmRunner, 'ask'> {
  const runner = c.ports.runnerFor(accountId);
  return {
    async ask(owner, question, signal) {
      assertCurrent(c);
      return runner.ask(owner, { ...question, prompt: (content, state) => { assertCurrent(c); return question.prompt(content, state); } }, signal);
    },
  };
}
