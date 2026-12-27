import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import { getBot, type BotRow } from '../storage/chat-bots.ts';
import { getConversation } from '../storage/chat-conversations.ts';
import { finishMessage, type InboxRow } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import type { Writer } from '../storage/writer.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { admit } from './allowlist.ts';
import type { ChatContext, ChatModel, OpenPorts, RunningBot } from './context.ts';
import { BotChanged } from './inbound.ts';
import type { ChatTransport } from './transport.ts';

/**
 * Whether a bot may still do something for somebody. A message was let in once, but it can wait or be worked on for long, and
 * the lists or the content level can change meanwhile (invariant I-32). So this is asked again before everything that counts.
 * Nobody else compares a revision or the time when a bot was set up.
 */
interface Standing extends Pick<ChatContext, 'db'> { bot: Pick<RunningBot, 'id' | 'revision' | 'createdAt'> }

/** The bot with its settings of now. Null if it was removed, also when another one has its id: that one can even have the same revision. */
function storedBot({ db, bot }: Standing): BotRow | null {
  const stored = getBot(db, bot.id);
  return stored?.createdAt === bot.createdAt ? stored : null;
}
/** Whether the settings are still those of this worker. */
export const isCurrent = (standing: Standing): boolean => storedBot(standing)?.revision === standing.bot.revision;

/** Throws under other settings than those of this worker. The next one deals with the message under the new ones. */
export function assertCurrent(standing: Standing): BotRow {
  const stored = storedBot(standing);
  if (stored?.revision !== standing.bot.revision) throw new BotChanged();
  return stored;
}

/** Somebody who was taken off the lists hears nothing more. */
export function isListed(standing: Standing, conversationId: number): boolean {
  const { db } = standing;
  const current = storedBot(standing);
  const conversation = getConversation(db, conversationId);
  return current !== null && conversation !== null && current.userIds.includes(conversation.userId) && current.chatIds.includes(conversation.chatId);
}

/** Whether the bot may say anything at all. One that is switched off, or on only to see who writes, is silent, and what it has to say waits. */
export function maySpeak(standing: Standing): boolean {
  const current = storedBot(standing);
  return current !== null && current.enabled && !current.discover;
}

/** The ways of a worker to the database, the models, the mail server and the files of the chat. Each asks by itself, also after a wait inside of it, so that no caller has to. */
export function guarded(standing: Standing, { writer, ports, download }: { writer: Writer; ports: OpenPorts; download: ChatTransport['download'] }): Pick<ChatContext, 'writer' | 'ports' | 'load'> {
  const assertWanted = () => { assertCurrent(standing); };
  return {
    writer: writer.guardedBy(assertWanted),
    ports: {
      ...ports, runnerFor: (accountId) => guardedModel(ports.runnerFor(accountId), assertWanted),
      findFolder: async (accountId, folder, signal) => { assertWanted(); return ports.findFolder(accountId, folder, signal, assertWanted); },
    },
    load: async (file, maxBytes, signal) => { assertWanted(); return download(file, maxBytes, signal, () => { assertWanted(); return true; }); },
  };
}

/** Asked in the prompt too, so that a question is neither counted nor logged if the answer is known by then. */
const guardedModel = (runner: LlmRunner, assertWanted: () => void): ChatModel => ({
  hasModel: (owner) => runner.hasModel(owner),
  async ask(owner, question, signal) {
    assertWanted();
    return runner.ask(owner, { ...question, assertWanted, prompt: (content, state) => { assertWanted(); return question.prompt(content, state); } }, signal);
  },
});

type Message = Pick<InboxRow, 'id' | 'conversationId' | 'sentAt'>;
/** The rule for a message that came in, once more in the transaction that deals with it. If it is not admitted now, it is over. */
export const isAdmitted = (c: ChatContext, message: Message): boolean => admitUnder(assertCurrent(c), c, message);
/**
 * The same for a code, in the transaction that decides it. It does not wait for the next worker: under other settings that
 * still admit it the decision finds that the confirmation does not stand any more, and ends it as revoked.
 */
export function isCodeAdmitted(c: ChatContext, message: Message): boolean {
  const current = storedBot(c);
  if (!current) throw new BotChanged();
  return admitUnder(current, c, message);
}
function admitUnder(bot: BotRow, { db, now }: ChatContext, { id, conversationId, sentAt }: Message): boolean {
  const conversation = getConversation(db, conversationId);
  if (!conversation) throw new BotChanged();
  const at = now();
  const admission = admit({ isPerson: true, userId: conversation.userId, chatId: conversation.chatId, sentAt }, bot, at);
  if (admission === 'admitted') return true;
  finishMessage(db, id);
  if (admission === 'old') queueLine(db, conversationId, CHAT_TEXT.oldMessages(1), at);
  return false;
}
