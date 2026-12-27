import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ChatType } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';

/** Something the program has to say, also after a crash. Never text of a mail. */
export interface OutboxRow { id: number; conversationId: number; confirmationId: string | null; chatId: string; chatType: ChatType; text: string; attempts: number; createdAt: number }

export function queueLine(db: DatabaseSync, conversationId: number, text: string, now: number, confirmationId: string | null = null): void {
  db.prepare("INSERT INTO chat_outbox (conversation_id, confirmation_id, text, state, created_at) VALUES (?, ?, ?, 'pending', ?)").run(conversationId, confirmationId, text.slice(0, 8000), now);
}

const toRow = (row: Record<string, SQLOutputValue>): OutboxRow => ({
  id: Number(row['id']), conversationId: Number(row['conversation_id']), confirmationId: row['confirmation_id'] as string | null, chatId: String(row['chat_id']), chatType: row['chat_type'] as ChatType,
  text: String(row['text']), attempts: Number(row['attempts']), createdAt: Number(row['created_at']),
});
/** The first line of each conversation, if it is due: a later one never overtakes it. */
const FIRST = `SELECT o.*, c.chat_id, c.chat_type FROM chat_outbox o JOIN chat_conversations c ON c.id = o.conversation_id
  WHERE c.bot_id = ? AND o.state = 'pending' AND NOT EXISTS (SELECT 1 FROM chat_outbox e WHERE e.conversation_id = o.conversation_id AND e.state IN ('pending','sending') AND e.id < o.id)`;
/** Also those whose time lies further ahead than any pause, because the clock was set back. */
export const dueLines = (db: DatabaseSync, botId: string, now: number): OutboxRow[] =>
  db.prepare(`${FIRST} AND (o.not_before IS NULL OR o.not_before <= ? OR o.not_before > ?) ORDER BY o.id`).all(botId, now, now + LIMITS.retryAfterCapMs).map(toRow);
export function nextLineAt(db: DatabaseSync, botId: string): number | null {
  const found = db.prepare(`SELECT min(coalesce(not_before, 0)) AS at FROM (${FIRST})`).get(botId)!['at'];
  return found === null ? null : Number(found);
}
/** False if the row is gone or somebody else has it. */
export const claimLine = (db: DatabaseSync, id: number): boolean => db.prepare("UPDATE chat_outbox SET state = 'sending', attempts = attempts + 1 WHERE id = ? AND state = 'pending'").run(id).changes === 1;
export function endLine(db: DatabaseSync, id: number, state: 'sent' | 'failed'): void { db.prepare('UPDATE chat_outbox SET state = ? WHERE id = ?').run(state, id); }
export function postponeLine(db: DatabaseSync, id: number, notBefore: number): void { db.prepare("UPDATE chat_outbox SET state = 'pending', not_before = ? WHERE id = ?").run(notBefore, id); }
/** Gives back a line that was claimed but not sent, without counting it as an attempt. */
export function returnLine(db: DatabaseSync, id: number, notBefore: number): void { db.prepare("UPDATE chat_outbox SET state = 'pending', attempts = attempts - 1, not_before = ? WHERE id = ?").run(notBefore, id); }
/** What a dead process was sending. It may arrive twice, except where the service knows the message by its id. */
export function recoverOutbox(db: DatabaseSync, botId: string | null = null): void {
  db.prepare("UPDATE chat_outbox SET state = 'pending' WHERE state = 'sending' AND conversation_id IN (SELECT id FROM chat_conversations WHERE bot_id = coalesce(?, bot_id))").run(botId);
}
