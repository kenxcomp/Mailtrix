import type { DatabaseSync } from 'node:sqlite';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';

/** Files that the user sent into a chat and that no draft has taken yet. They count for the store like those of a draft. */
export interface Upload { id: number; at: number; file: AttachedFile }

export function addUpload(db: DatabaseSync, { conversationId, accountId }: { conversationId: number; accountId: string }, fileId: number, now: number): void {
  db.prepare('INSERT INTO chat_files (conversation_id, account_id, file_id, created_at) VALUES (?, ?, ?, ?)').run(conversationId, accountId, fileId, now);
}
/** Oldest first. The place in this list is the number of an upload. */
export const listUploads = (db: DatabaseSync, { conversationId, accountId }: { conversationId: number; accountId: string }, now: number): Upload[] =>
  db.prepare(`SELECT c.id, c.created_at, f.sha256, f.filename, f.mime_type, f.size FROM chat_files c JOIN attachment_files f ON f.id = c.file_id
    WHERE c.conversation_id = ? AND c.account_id = ? AND c.created_at > ? ORDER BY c.id`).all(conversationId, accountId, now - LIMITS.chatUploadKeepMs).map((row) => ({
    id: Number(row['id']), at: Number(row['created_at']),
    file: { sha256: String(row['sha256']), filename: String(row['filename']), mime_type: String(row['mime_type']), size: Number(row['size']), origin: 'file', source_position: null },
  }));
export function removeUpload(db: DatabaseSync, id: number): void { db.prepare('DELETE FROM chat_files WHERE id = ?').run(id); }
