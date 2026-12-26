import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { isBusy } from './transaction.ts';

const POLL_MS = 50;

export interface ProcessLock { release(): void }

/** Exclusive lock held through an open SQLite transaction on `<home>/<file>`. Null when another holder exists. */
export function tryLock(home: string, file: string): ProcessLock | null {
  const path = join(home, file);
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    db.close();
    if (isBusy(error)) return null;
    throw error;
  }
  chmodSync(path, 0o600);
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      // Closing drops the open transaction and with it the lock.
      db.close();
    },
  };
}

/** Whether someone holds the lock. Changes nothing, not even by creating the file. */
export function isLocked(home: string, file: string): boolean {
  const path = join(home, file);
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
  try {
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    throw error;
  } finally {
    db.close();
  }
}

/** Waits a bounded time for a lock that is held only for short operations. */
export async function waitForLock(home: string, file: string, waitMs: number = LIMITS.credentialLockWaitMs, signal?: AbortSignal): Promise<ProcessLock> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const lock = tryLock(home, file);
    if (lock) return lock;
    if (performance.now() > deadline) throw new MailtrixError('conflict', 'another credential command is still running');
    await delay(POLL_MS, undefined, signal ? { signal } : {});
  }
}
