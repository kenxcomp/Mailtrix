import type { DatabaseSync } from 'node:sqlite';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { findFile } from '../storage/attachment-files.ts';
import { readStored } from '../storage/attachment-store.ts';

/** Whether the account may send exactly these files. A digest alone gives no right to bytes that another account has stored. */
export const mayUseFiles = (db: DatabaseSync, accountId: string, files: readonly AttachedFile[]): boolean => files.every((file) => findFile(db, accountId, file) !== null);

/** Whether every file is there with the bytes that its digest names. */
export const areFilesIntact = (home: string, files: readonly AttachedFile[]): boolean => files.every((file) => readStored(home, file) !== null);
