import type { DatabaseSync } from 'node:sqlite';
import { deleteUnusedFiles } from '../storage/attachment-cleanup.ts';
import { isNamed } from '../storage/attachment-files.ts';
import { sweepStore } from '../storage/attachment-store.ts';
import { immediateWithRetry } from '../storage/transaction.ts';

/**
 * First the rows that nothing uses, then the files without a row, each in its own transaction: a crash or rollback leaves
 * at most a file too many. The lock of the second one keeps a file whose digest is being stored again.
 */
export async function cleanAttachments(db: DatabaseSync, home: string, now: () => number, assertAlive: () => void = () => {}): Promise<void> {
  await immediateWithRetry(db, () => { assertAlive(); deleteUnusedFiles(db, now()); });
  await immediateWithRetry(db, () => { assertAlive(); sweepStore(home, (sha256) => isNamed(db, sha256), now()); });
}
