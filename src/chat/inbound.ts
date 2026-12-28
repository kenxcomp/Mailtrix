import type { DatabaseSync } from 'node:sqlite';
import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { ensureConversation } from '../storage/chat-conversations.ts';
import { countWaiting, insertInbox, isKnownMessage, setCursor } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import { recordRefused } from '../storage/chat-senders.ts';
import { admit, type Access } from './allowlist.ts';
import type { ChatFile, InboundMessage } from './transport.ts';

/** What is kept of a message until it is dealt with. */
export interface Payload { typed: string | null; quoted: string | null; files: ChatFile[]; leftOut: InboundMessage['leftOut'] }

/**
 * The bot was set up anew since its worker started. What came in is asked for again under the new settings. `refused`: this
 * stopped only the repetition of a request, which the service had refused with this code.
 */
export class BotChanged extends MailtrixError {
  readonly refused: ErrorCode | null;
  constructor(refused: ErrorCode | null = null) { super('conflict', 'the settings of the chat bot changed'); this.refused = refused; }
}

const EMPTY = (message: InboundMessage) => message.typed === null && message.quoted === null && message.files.length === 0 && message.leftOut === null;

/**
 * Runs in one transaction. The lists are the ones that `access` reads there. Who is not admitted leaves an id and a number.
 * Returns the conversations with something new.
 */
export function takeIn(db: DatabaseSync, botId: string, access: () => Access | null, messages: readonly InboundMessage[], cursor: string | undefined, now: number): number[] {
  const current = access();
  if (current === null || !current.enabled) throw new BotChanged();
  const touched = new Set<number>();
  const old = new Map<number, number>();
  const full = new Set<number>();
  for (const message of messages) {
    if (isKnownMessage(db, botId, message.key)) continue;
    const admission = admit(message, current, now);
    if (admission === 'not_a_person' || admission === 'stranger') { recordRefused(db, botId, admission === 'stranger' ? message : null, now); continue; }
    if (EMPTY(message)) continue;
    const conversation = ensureConversation(db, { botId, chatId: message.chatId, userId: message.userId, chatType: message.chatType }, now);
    const isOld = admission === 'old';
    const isFull = !isOld && countWaiting(db, conversation.id) >= LIMITS.chatInboxMax;
    const { typed, quoted, files, leftOut } = message;
    insertInbox(db, { botId, key: message.key, conversationId: conversation.id, sentAt: message.sentAt, payload: isOld || isFull ? null : { typed, quoted, files, leftOut } satisfies Payload }, now);
    touched.add(conversation.id);
    if (isOld) old.set(conversation.id, (old.get(conversation.id) ?? 0) + 1);
    if (isFull) full.add(conversation.id);
  }
  for (const [id, count] of old) queueLine(db, id, CHAT_TEXT.oldMessages(count), now);
  for (const id of full) queueLine(db, id, CHAT_TEXT.inboxFull, now);
  if (cursor !== undefined) setCursor(db, botId, cursor, now);
  return [...touched];
}
