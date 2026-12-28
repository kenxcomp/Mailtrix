import type { DatabaseSync } from 'node:sqlite';
import type { ChatType } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { writeAudit } from './audit.ts';

/** Somebody who wrote and is not listed. Ids and a number only: nothing that was written (invariant I-32). */
export interface RefusedRow { userId: string; chatId: string; chatType: ChatType; count: number; lastAt: number }

const isId = (id: string) => id.length >= 1 && id.length <= 128;

/** Counts one refused message. The log gets the number at most once in an hour, so that a stranger cannot fill it. */
export function recordRefused(db: DatabaseSync, botId: string, sender: Pick<RefusedRow, 'userId' | 'chatId' | 'chatType'> | null, now: number): void {
  if (sender && isId(sender.userId) && isId(sender.chatId)) {
    const known = db.prepare('UPDATE chat_refused_senders SET count = count + 1, last_at = ?, chat_type = ? WHERE bot_id = ? AND user_id = ? AND chat_id = ?').run(now, sender.chatType, botId, sender.userId, sender.chatId);
    if (known.changes === 0) db.prepare('INSERT INTO chat_refused_senders (bot_id, user_id, chat_id, chat_type, count, last_at) VALUES (?, ?, ?, ?, 1, ?)').run(botId, sender.userId, sender.chatId, sender.chatType, now);
    db.prepare(`DELETE FROM chat_refused_senders WHERE bot_id = ?1 AND (user_id, chat_id) NOT IN (SELECT user_id, chat_id FROM chat_refused_senders WHERE bot_id = ?1 ORDER BY last_at DESC, user_id, chat_id LIMIT ?2)`)
      .run(botId, LIMITS.chatRefusedSendersMax);
  }
  db.prepare('UPDATE chat_bots SET denied_count = denied_count + 1 WHERE id = ?').run(botId);
  if (dueDenied(db, now).includes(botId)) logDenied(db, botId, now);
}

/** The bots whose number may go to the log now. A time in the future means that the clock was set back. */
export const dueDenied = (db: DatabaseSync, now: number): string[] =>
  db.prepare('SELECT id FROM chat_bots WHERE denied_count > 0 AND (denied_logged_at IS NULL OR denied_logged_at > ?1 OR ?1 - denied_logged_at >= ?2) ORDER BY id').all(now, LIMITS.chatDeniedLogMs).map((row) => String(row['id']));

/** Writes the number of refused messages since the last time, if there are any. */
export function logDenied(db: DatabaseSync, botId: string, now: number): void {
  const row = db.prepare('SELECT denied_count FROM chat_bots WHERE id = ? AND denied_count > 0').get(botId);
  if (!row) return;
  writeAudit(db, { at: now, actor: 'daemon', event: 'chat.denied', detail: { bot: botId, count: Number(row['denied_count']) } });
  db.prepare('UPDATE chat_bots SET denied_count = 0, denied_logged_at = ? WHERE id = ?').run(now, botId);
}

/** Newest first. */
export const refusedSenders = (db: DatabaseSync, botId: string): RefusedRow[] => db.prepare('SELECT * FROM chat_refused_senders WHERE bot_id = ? ORDER BY last_at DESC, user_id, chat_id').all(botId)
  .map((row) => ({ userId: String(row['user_id']), chatId: String(row['chat_id']), chatType: row['chat_type'] as ChatType, count: Number(row['count']), lastAt: Number(row['last_at']) }));
