import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { InboxState } from '../domain/contracts/chat-names.ts';

/** A message of a listed user. What it says is gone as soon as it is dealt with. */
export interface InboxRow<P = unknown> { id: number; botId: string; conversationId: number; sentAt: number; payload: P; state: InboxState; attempts: number }

const toRow = <P>(row: Record<string, SQLOutputValue>): InboxRow<P> => ({
  id: Number(row['id']), botId: String(row['bot_id']), conversationId: Number(row['conversation_id']), sentAt: Number(row['sent_at']), payload: JSON.parse(String(row['payload_json'])) as P,
  state: row['state'] as InboxState, attempts: Number(row['attempts']),
});

/** Whether the service delivered it before. */
export const isKnownMessage = (db: DatabaseSync, botId: string, key: string): boolean => db.prepare('SELECT 1 FROM chat_inbox WHERE bot_id = ? AND external_key = ?').get(botId, key) !== undefined;
/** Without a payload it counts as dealt with, and only its key stays. */
export function insertInbox(db: DatabaseSync, { botId, key, conversationId, sentAt, payload }: { botId: string; key: string; conversationId: number; sentAt: number; payload: object | null }, now: number): number {
  return Number(db.prepare('INSERT INTO chat_inbox (bot_id, external_key, conversation_id, sent_at, received_at, payload_json, state) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(botId, key, conversationId, sentAt, now, payload === null ? null : JSON.stringify(payload), payload === null ? 'done' : 'waiting').lastInsertRowid);
}
export const countWaiting = (db: DatabaseSync, conversationId: number): number => Number(db.prepare("SELECT count(*) AS n FROM chat_inbox WHERE conversation_id = ? AND state = 'waiting'").get(conversationId)!['n']);

/** The conversations of a bot in which somebody waits for an answer. */
export const waitingConversations = (db: DatabaseSync, botId: string): number[] =>
  db.prepare("SELECT DISTINCT conversation_id FROM chat_inbox WHERE bot_id = ? AND state = 'waiting' ORDER BY id").all(botId).map((row) => Number(row['conversation_id']));
/** Oldest first. */
export const waitingMessages = <P>(db: DatabaseSync, conversationId: number): InboxRow<P>[] =>
  db.prepare("SELECT * FROM chat_inbox WHERE conversation_id = ? AND state = 'waiting' ORDER BY id").all(conversationId).map((row) => toRow<P>(row));

/** False if somebody else has it already. */
export const startMessage = (db: DatabaseSync, id: number): boolean => db.prepare("UPDATE chat_inbox SET state = 'running', attempts = attempts + 1 WHERE id = ? AND state = 'waiting'").run(id).changes === 1;
export function finishMessage(db: DatabaseSync, id: number): void { db.prepare("UPDATE chat_inbox SET state = 'done', payload_json = NULL WHERE id = ? AND state <> 'done'").run(id); }

/** After a crash. One that was begun twice without an end is not tried a third time. Returns the conversations whose message was given up. */
export function recoverInbox(db: DatabaseSync, attemptsMax: number, botId: string | null = null): number[] {
  const lost = db.prepare("SELECT id, conversation_id FROM chat_inbox WHERE state = 'running' AND attempts >= ? AND bot_id = coalesce(?, bot_id)").all(attemptsMax, botId);
  for (const row of lost) finishMessage(db, Number(row['id']));
  db.prepare("UPDATE chat_inbox SET state = 'waiting' WHERE state = 'running' AND bot_id = coalesce(?, bot_id)").run(botId);
  return [...new Set(lost.map((row) => Number(row['conversation_id'])))];
}

/** Stored with the messages, so that the service never hears of one as received that is not here. */
export function setCursor(db: DatabaseSync, botId: string, cursor: string, now: number): void { db.prepare('UPDATE chat_bots SET cursor = ?, cursor_at = ? WHERE id = ?').run(cursor, now, botId); }
export function getCursor(db: DatabaseSync, botId: string): { cursor: string; at: number } | null {
  const row = db.prepare('SELECT cursor, cursor_at FROM chat_bots WHERE id = ? AND cursor IS NOT NULL').get(botId);
  return row ? { cursor: String(row['cursor']), at: Number(row['cursor_at']) } : null;
}
