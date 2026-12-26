import { LIMITS } from '../../domain/contracts/limits.ts';
import type { FeedContext } from './cycle.ts';
import type { LoadedMessage, PendingMessage } from './ports.ts';

/**
 * Loads what waits, oldest first. All steps share the budget of the cycle, and return false when that or a stop ended
 * them before the last message. No message is tried twice in one cycle, so a failure counts only once.
 */
export class Loader {
  readonly #context: FeedContext;
  readonly #batches: Batches;
  readonly #tried = new Set<string>();
  constructor(context: FeedContext) { this.#context = context; this.#batches = new Batches(context); }

  /** Everything that did not fail before. */
  async loadFresh(): Promise<boolean> {
    for (const message of this.#waiting()) if (!this.#failedBefore(message) && !(await this.#add(message))) return false;
    await this.#batches.flush();
    return true;
  }

  /** What failed before. */
  failed(): PendingMessage[] { return this.#waiting().filter((message) => this.#failedBefore(message) && !this.#tried.has(message.remoteId)); }

  /** For what failed before, so that none of it takes others with it. */
  async loadAlone(message: PendingMessage): Promise<boolean> {
    const added = await this.#add(message);
    await this.#batches.flush();
    return added;
  }

  /** What became ready since. */
  async loadRest(): Promise<boolean> {
    if (!(await this.loadFresh())) return false;
    for (const message of this.failed()) if (!(await this.loadAlone(message))) return false;
    return true;
  }

  #add(message: PendingMessage): Promise<boolean> { this.#tried.add(message.remoteId); return this.#batches.add(message); }
  #waiting(): PendingMessage[] { return this.#context.deps.store.toLoad(this.#context.account.id); }
  #failedBefore({ remoteId, failures }: PendingMessage): boolean { return failures > 0 || this.#context.memory.failed.has(remoteId); }
}

class Batches {
  readonly #context: FeedContext;
  #messages = LIMITS.cycleMaxMessages as number;
  #bytes = LIMITS.cycleMaxBytes as number;
  #batch: LoadedMessage[] = [];
  #batchBytes = 0;
  constructor(context: FeedContext) { this.#context = context; }

  /** False when no further message may be loaded in this cycle. What was added before is stored then. */
  async add(message: PendingMessage): Promise<boolean> {
    const { stop, failures } = this.#context;
    const { remoteId, size, known } = message;
    if (stop.aborted || (!known && (this.#messages <= 0 || this.#bytes <= 0))) { await this.flush(); return false; }
    if (known) {
      this.#batch.push({ remoteId, size, message: null });
    } else if (!failures.isBroken('source')) {
      if (this.#batchBytes + Math.min(size ?? 0, LIMITS.sourceMaxBytes) > LIMITS.batchMaxBytes) await this.flush();
      await this.#load(message);
    }
    if (this.#batch.length >= LIMITS.batchMaxMessages || this.#batchBytes >= LIMITS.batchMaxBytes) await this.flush();
    return true;
  }

  async flush(): Promise<void> {
    if (this.#batch.length === 0) return;
    const { deps, owner, commit, progress } = this.#context;
    const batch = this.#batch;
    this.#batch = [];
    this.#batchBytes = 0;
    progress.stored += await commit(() => deps.store.commitMessages(owner, batch, deps.now().getTime()));
    progress.committed = true;
  }

  async #load({ remoteId, size }: PendingMessage): Promise<void> {
    const { deps, session, account, owner, failures, signal, commit } = this.#context;
    let answer: Awaited<ReturnType<typeof failures.attempt<Awaited<ReturnType<typeof session.source>>>>>;
    try {
      answer = await failures.attempt('source', remoteId, () => session.source(remoteId, size, LIMITS.sourceMaxBytes));
    } catch (error) {
      // The end of the cycle, for example because the provider asks to wait. What is loaded already need not be loaded again.
      if (!signal.aborted) await this.flush();
      throw error;
    }
    if (!answer) return;
    const source = answer.value;
    if (!source) { await commit(() => deps.store.settle(owner, remoteId, null)); return; }
    this.#messages -= 1;
    this.#bytes -= source.bytes.length;
    this.#batchBytes += source.bytes.length;
    this.#batch.push({ remoteId, size: size ?? source.bytes.length, message: await deps.read(source.bytes, source.complete, account) });
  }
}
