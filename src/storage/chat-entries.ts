import type { DatabaseSync } from 'node:sqlite';
import type { ChatEntryRole } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';

/** What was said about one account in one conversation, for the next question to a model. Never holds a code. */
export interface Entry { id: number; at: number; role: ChatEntryRole; text: string; /** Holds a body or summary, or may repeat one. */ hasMail: boolean; /** Exactly what the listed user wrote. */ isTyped: boolean }

export function addEntry(db: DatabaseSync, { conversationId, accountId }: { conversationId: number; accountId: string }, { role, text, hasMail, isTyped }: Omit<Entry, 'id' | 'at'>, now: number): void {
  db.prepare('INSERT INTO chat_entries (conversation_id, account_id, at, role, text, has_mail, is_typed) VALUES (?, ?, ?, ?, ?, ?, ?)').run(conversationId, accountId, now, role, text, hasMail ? 1 : 0, isTyped ? 1 : 0);
  db.prepare('DELETE FROM chat_entries WHERE conversation_id = ?1 AND account_id = ?2 AND id NOT IN (SELECT id FROM chat_entries WHERE conversation_id = ?1 AND account_id = ?2 ORDER BY id DESC LIMIT ?3)')
    .run(conversationId, accountId, LIMITS.chatContextEntries);
}
/** Oldest first. Of this account only (invariant I-38). */
export const listEntries = (db: DatabaseSync, { conversationId, accountId }: { conversationId: number; accountId: string }): Entry[] =>
  db.prepare('SELECT * FROM chat_entries WHERE conversation_id = ? AND account_id = ? ORDER BY id').all(conversationId, accountId).map((row) => ({
    id: Number(row['id']), at: Number(row['at']), role: row['role'] as ChatEntryRole, text: String(row['text']), hasMail: row['has_mail'] === 1, isTyped: row['is_typed'] === 1,
  }));
