import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { MailtrixError } from '../domain/errors.ts';

const SQLITE_BUSY = 5;
const RETRY_DELAYS_MS = [50, 100, 200, 400];

export function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && (code & 0xff) === SQLITE_BUSY;
}

/** Runs `fn` in one `BEGIN IMMEDIATE` transaction. `fn` must be synchronous: nothing may be awaited inside. */
export function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

const busy = () => new MailtrixError('conflict', 'the database is busy, try again');

/** Every attempt already waits for `busy_timeout`. Retries only when the lock was never obtained. */
export async function immediateWithRetry<T>(db: DatabaseSync, fn: () => T): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return immediate(db, fn);
    } catch (error) {
      if (!isBusy(error)) throw error;
      const wait = RETRY_DELAYS_MS[attempt];
      if (wait === undefined) throw busy();
      await delay(wait);
    }
  }
}

/** For synchronous callers. */
export function immediateBlocking<T>(db: DatabaseSync, fn: () => T): T {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return immediate(db, fn);
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (attempt >= 3) throw busy();
    }
  }
}

/** A consistent read snapshot. */
export function readTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}
