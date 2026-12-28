import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import { immediateWithRetry } from './transaction.ts';

/** The account a piece of work was started for. */
export interface Owner { id: string; generation: string }

/** The account was removed, re-added or got a new password while work for it was in progress. */
export class StaleAccountError extends MailtrixError {
  constructor() { super('conflict', 'the account changed while work for it was in progress'); }
}

/**
 * The only way the daemon writes. Work for an account is discarded when its generation changed
 * (invariant I-10), and nothing is written once `assertAlive` throws.
 */
export class Writer {
  readonly #db: DatabaseSync;
  readonly #assertAlive: () => void;
  constructor(db: DatabaseSync, assertAlive: () => void) {
    this.#db = db;
    this.#assertAlive = assertAlive;
  }
  /** The same writer for a part of the program that needs more: nothing is written once `check` throws. It runs first in each transaction. */
  guardedBy(check: () => void): Writer {
    return new Writer(this.#db, () => { this.#assertAlive(); check(); });
  }
  /** For what belongs to no account, such as schedules. */
  runShared<T>(fn: () => T): Promise<T> {
    return immediateWithRetry(this.#db, () => {
      this.#assertAlive();
      return fn();
    });
  }
  run<T>(owner: Owner, fn: () => T): Promise<T> {
    return this.runShared(() => {
      const row = this.#db.prepare('SELECT generation FROM accounts WHERE id = ?').get(owner.id);
      if (row?.['generation'] !== owner.generation) throw new StaleAccountError();
      return fn();
    });
  }
}
