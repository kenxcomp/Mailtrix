import type { DatabaseSync } from 'node:sqlite';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';

type FileRow = Pick<AttachedFile, 'sha256' | 'filename' | 'mime_type' | 'size' | 'origin'>;

/** `attachment_files` is the only proof that an account may send certain bytes under a certain name. */
export function findFile(db: DatabaseSync, accountId: string, { sha256, filename, mime_type, size, origin }: FileRow): number | null {
  const row = db.prepare('SELECT id FROM attachment_files WHERE account_id = ? AND sha256 = ? AND filename = ? AND mime_type = ? AND origin = ? AND size = ?').get(accountId, sha256, filename, mime_type, origin, size);
  return row ? Number(row['id']) : null;
}

/** Call it in the transaction that gives the bytes their final name. */
export function addFile(db: DatabaseSync, accountId: string, file: FileRow, now: number): number {
  return findFile(db, accountId, file) ?? Number(db.prepare('INSERT INTO attachment_files (account_id, sha256, filename, mime_type, size, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(accountId, file.sha256, file.filename, file.mime_type, file.size, file.origin, now).lastInsertRowid);
}

/** Bytes that all accounts share count once. */
export const namedBytes = (db: DatabaseSync): number => Number(db.prepare('SELECT coalesce(sum(size), 0) AS n FROM (SELECT max(size) AS size FROM attachment_files GROUP BY sha256)').get()!['n']);

export const isNamed = (db: DatabaseSync, sha256: string): boolean => db.prepare('SELECT 1 FROM attachment_files WHERE sha256 = ? LIMIT 1').get(sha256) !== undefined;
