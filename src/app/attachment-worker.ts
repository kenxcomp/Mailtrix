import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import { dueTime } from '../domain/deadline.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig } from '../domain/types.ts';
import { getStatus } from '../storage/accounts.ts';
import { failFetch, nextWanted, nextWantedAt } from '../storage/draft-attachments.ts';
import { getDraft, type StoredDraft } from '../storage/drafts.ts';
import { StaleAccountError, type Owner, type Writer } from '../storage/writer.ts';
import { backoffDelay, needsUser } from '../sync/backoff.ts';
import { localFiles, orDiscard, storeAttachments, withOriginals } from './attachment-files.ts';
import type { EngineCheckpoint } from './engine.ts';
import { fetchOriginals } from './original-fetch.ts';
import { NotInPlace, type OriginalDeps } from './original-source.ts';

export interface AttachmentContext {
  home: string; db: DatabaseSync; writer: Writer; random: () => number; originals: OriginalDeps;
  reach: (name: EngineCheckpoint, accountId: string) => Promise<void>;
}
/** Besides the retryable codes: the user can repair the login. */
const MAY_PASS: ReadonlySet<string> = new Set(['auth_failed', 'credential_missing']);

/** Fetches what the drafts of agents want from their originals, one after the other (plan 4A, section 6.7). */
export class AttachmentWorker {
  readonly #context: AttachmentContext;
  readonly #account: AccountConfig;
  readonly #owner: Owner;
  constructor(context: AttachmentContext, account: AccountConfig) {
    this.#context = context;
    this.#account = account;
    this.#owner = { id: account.id, generation: account.generation };
  }

  /** Rejects only when the account changed or storage fails. */
  async run(signal: AbortSignal, stop: AbortSignal): Promise<void> {
    while (!signal.aborted && !stop.aborted && this.#heldUntil() <= this.#now()) {
      const id = nextWanted(this.#context.db, this.#owner.id, this.#now());
      if (id === null) return;
      await this.#fetch(id, signal);
    }
  }

  /** When time alone gives this worker something to do, or null. */
  nextDue(): number | null {
    const { db } = this.#context;
    if (nextWanted(db, this.#owner.id, Infinity) === null) return null;
    const due = Math.max(this.#heldUntil(), nextWanted(db, this.#owner.id, this.#now()) === null ? dueTime(nextWantedAt(db, this.#owner.id) ?? 0, this.#now()) : 0);
    return due === Infinity ? null : due;
  }

  #now(): number { return this.#context.originals.clock.now().getTime(); }

  /** As in sync: not while only the user can make the account work, nor while the server has asked to wait. That uses up no attempt. */
  #heldUntil(): number {
    const { state, retryAfterUntil } = getStatus(this.#context.db, this.#owner.id);
    return needsUser(state) ? Infinity : dueTime(retryAfterUntil ?? 0, this.#now());
  }

  async #fetch(id: string, signal: AbortSignal): Promise<void> {
    const { home, db, writer, originals, reach } = this.#context;
    const draft = getDraft(db, id);
    if (!draft || !isWanted(draft)) return;
    try {
      const wish = { messageId: draft.messageId!, selection: draft.attachOriginal as Exclude<StoredDraft['attachOriginal'], 'none'>, taken: localFiles(draft.attachments) };
      const staged = await fetchOriginals({ ...originals, home, db }, this.#account, wish, signal);
      await orDiscard(staged, async () => {
        await reach('attachments.fetched', this.#owner.id);
        const isStored = await writer.run(this.#owner, () => {
          const current = getDraft(db, id);
          // Discarded meanwhile, or the user has fetched them.
          if (!current || !isWanted(current)) return false;
          storeAttachments(db, home, 'daemon', current, withOriginals(current.attachments, staged), { settled: true }, this.#now());
          return true;
        });
        if (!isStored) throw new Overtaken();
      });
    } catch (error) {
      if (error instanceof Overtaken || signal.aborted) return;
      if (!(error instanceof MailtrixError) || error instanceof StaleAccountError) throw error;
      await this.#failed(id, error);
      return;
    }
    await reach('attachments.stored', this.#owner.id);
  }

  #failed(id: string, error: MailtrixError): Promise<void> {
    const { db, writer, random } = this.#context;
    return writer.run(this.#owner, () => {
      const current = getDraft(db, id);
      if (!current || !isWanted(current)) return;
      const now = this.#now();
      const attempts = current.attachmentsAttempts + 1;
      const mayPass = error.retryable || MAY_PASS.has(error.code) || error instanceof NotInPlace;
      const again = mayPass && attempts < LIMITS.attachmentFetchAttempts ? now + Math.max(backoffDelay(attempts, random()), error.retryAfterMs ?? 0) : null;
      failFetch(db, id, error.code, again, now);
    });
  }
}

const isWanted = (draft: StoredDraft): boolean => draft.state === 'ready' && draft.attachmentsState === 'wanted';
/** Not an error: the staged files are only thrown away. */
class Overtaken extends Error {}
