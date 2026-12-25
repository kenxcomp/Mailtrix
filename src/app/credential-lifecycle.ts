import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { writeAudit } from '../storage/audit.ts';
import { deleteRef, insertRef, leftoverRefs, ownerOfRef, setRefState, type CredentialKind } from '../storage/credential-refs.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { tryLock, waitForLock, type ProcessLock } from './lock.ts';
import type { ServiceCheckpoint } from './services.ts';

export interface LifecycleDeps {
  home: string; db: DatabaseSync; clock: Clock; credentials: CredentialStore; logger: Logger; actor: 'daemon' | 'cli';
  checkpoint?: (name: ServiceCheckpoint) => void | Promise<void>;
}

/** Steps of one locked credential operation. */
export interface CredentialSteps {
  /** Writes a new item, then runs `commit` with its ref. `commit` throws when the owner changed meanwhile. */
  store(kind: CredentialKind, secret: Secret, commit: (ref: string) => void): Promise<void>;
  /** Runs `commit` in one transaction. It marks the refs that are no longer needed as `deleting`. */
  release(commit: () => void): Promise<void>;
}

/** A test hook threw: the process counts as dead, so not even cleanup may run. */
class SimulatedCrash { readonly reason: unknown; constructor(reason: unknown) { this.reason = reason; } }

/**
 * Plan section 6.10. A new secret always gets a new Keychain item. The database decides which item is in
 * use, so a crash at any step leaves either the old or the new state, plus an item that cleanup deletes.
 */
export class CredentialLifecycle {
  readonly #deps: LifecycleDeps;
  constructor(deps: LifecycleDeps) { this.#deps = deps; }

  async exclusive(operation: (steps: CredentialSteps) => Promise<void>): Promise<void> {
    const lock = await waitForLock(this.#deps.home, HOME_FILES.credentialLock);
    try {
      await this.#cleanup();
      let failure: { error: unknown } | null = null;
      try {
        await operation({ store: (...args) => this.#store(...args), release: (commit) => this.#release(commit) });
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        failure = { error };
      }
      await this.#reach('credential.before_cleanup');
      await this.#cleanup();
      if (failure) throw failure.error;
    } catch (error) {
      throw error instanceof SimulatedCrash ? error.reason : error;
    } finally {
      lock.release();
    }
  }

  /** For daemon start. Skipped while a credential command runs: that command cleans up itself. */
  async cleanupIfIdle(): Promise<void> {
    let lock: ProcessLock | null = null;
    try {
      lock = tryLock(this.#deps.home, HOME_FILES.credentialLock);
      if (lock) await this.#cleanup();
    } finally {
      lock?.release();
    }
  }

  async #store(kind: CredentialKind, secret: Secret, commit: (ref: string) => void): Promise<void> {
    const { db, clock, credentials } = this.#deps;
    const ref = randomUUID();
    await immediateWithRetry(db, () => insertRef(db, ref, kind, clock.now().getTime()));
    await this.#reach('credential.ref_created');
    await credentials.set(ref, secret);
    await this.#reach('credential.item_written');
    await immediateWithRetry(db, () => {
      setRefState(db, ref, 'active', clock.now().getTime());
      commit(ref);
    });
    await this.#reach('credential.committed');
  }

  async #release(commit: () => void): Promise<void> {
    await immediateWithRetry(this.#deps.db, commit);
    await this.#reach('credential.committed');
  }

  /** A failed deletion is only logged: the ref stays, and the next command or daemon start tries again. */
  async #cleanup(): Promise<void> {
    const { db, clock, credentials, logger, actor } = this.#deps;
    for (const { ref, kind, state } of leftoverRefs(db)) {
      try {
        await credentials.delete(ref);
        await immediateWithRetry(db, () => {
          deleteRef(db, ref);
          // A ref that never became active was never recorded as stored.
          if (state === 'deleting') {
            writeAudit(db, { at: clock.now().getTime(), actor, event: 'credential.deleted', accountId: ownerOfRef(db, ref), detail: { ref, kind } });
          }
        });
      } catch (error) {
        logger.log('warn', 'credential.cleanup_failed', { code: error instanceof MailtrixError ? error.code : 'unexpected' });
      }
    }
  }

  async #reach(name: ServiceCheckpoint): Promise<void> {
    try {
      await this.#deps.checkpoint?.(name);
    } catch (error) {
      throw new SimulatedCrash(error);
    }
  }
}
