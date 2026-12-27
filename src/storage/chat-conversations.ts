import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ChatType } from '../domain/contracts/chat-names.ts';

/** One user in one chat with one bot. */
export interface Conversation {
  id: number; botId: string; chatId: string; userId: string; chatType: ChatType;
  /** The account that is worked on. Null after its removal. */
  accountId: string | null; draftId: string | null; /** Something in the draft may repeat a body or summary. */ draftHasMail: boolean; handles: { next: number; messages: Record<string, number> };
}
const toConversation = (row: Record<string, SQLOutputValue>): Conversation => ({
  id: Number(row['id']), botId: String(row['bot_id']), chatId: String(row['chat_id']), userId: String(row['user_id']), chatType: row['chat_type'] as ChatType,
  accountId: row['account_id'] as string | null, draftId: row['draft_id'] as string | null, draftHasMail: row['draft_has_mail'] === 1, handles: JSON.parse(String(row['handles_json'])) as Conversation['handles'],
});

export function getConversation(db: DatabaseSync, id: number): Conversation | null {
  const row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(id);
  return row ? toConversation(row) : null;
}
/** Begins with the first account of the bot. */
export function ensureConversation(db: DatabaseSync, { botId, chatId, userId, chatType }: Pick<Conversation, 'botId' | 'chatId' | 'userId' | 'chatType'>, now: number): Conversation {
  const row = db.prepare('SELECT * FROM chat_conversations WHERE bot_id = ? AND chat_id = ? AND user_id = ?').get(botId, chatId, userId);
  if (row) return toConversation(row);
  const { lastInsertRowid } = db.prepare(`INSERT INTO chat_conversations (bot_id, chat_id, user_id, chat_type, account_id, created_at)
    VALUES (?1, ?2, ?3, ?4, (SELECT account_id FROM chat_bot_accounts WHERE bot_id = ?1 ORDER BY position LIMIT 1), ?5)`).run(botId, chatId, userId, chatType, now);
  return getConversation(db, Number(lastInsertRowid))!;
}
/** In the order in which the bot has them. */
export const accountsOfBot = (db: DatabaseSync, botId: string): string[] => db.prepare('SELECT account_id FROM chat_bot_accounts WHERE bot_id = ? ORDER BY position').all(botId).map((row) => String(row['account_id']));

/** Nothing of the old account stays in reach: neither its draft nor a name for its mail. The draft itself is kept. */
export function setConversationAccount(db: DatabaseSync, { id, handles }: Conversation, accountId: string | null): void {
  db.prepare('UPDATE chat_conversations SET account_id = ?, draft_id = NULL, draft_has_mail = 0, handles_json = ? WHERE id = ?').run(accountId, JSON.stringify({ next: handles.next, messages: {} }), id);
}
export function setConversationDraft(db: DatabaseSync, id: number, draft: { id: string; hasMail: boolean } | null): void {
  db.prepare('UPDATE chat_conversations SET draft_id = ?, draft_has_mail = ? WHERE id = ?').run(draft?.id ?? null, draft?.hasMail ? 1 : 0, id);
}
export function setHandles(db: DatabaseSync, id: number, handles: Conversation['handles']): void { db.prepare('UPDATE chat_conversations SET handles_json = ? WHERE id = ?').run(JSON.stringify(handles), id); }
