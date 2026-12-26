import type { FeedContext } from './cycle.ts';
import { latestFailureLast } from './failures.ts';
import type { FeedRow } from './ports.ts';

/** Reads the current state of messages. No message is read twice in one cycle. */
export class Checker {
  readonly #context: FeedContext;
  readonly #tried = new Set<string>();
  constructor(context: FeedContext) { this.#context = context; }

  /** Everything that did not fail before. Old mail whose turn in a first listing has not come is left to `chooseNewest`. */
  async checkFresh(): Promise<void> {
    const { deps, account } = this.#context;
    for (const row of deps.store.toCheck(account.id)) if (this.isFresh(row) && !(deps.newestFirst && row.waits)) await this.check(row);
  }

  /** What failed in an earlier cycle. It comes last, so that it takes nothing from the others. */
  async checkFailed(): Promise<void> {
    const { deps, account, memory } = this.#context;
    for (const row of latestFailureLast(deps.store.toCheck(account.id), memory.failed)) if (!this.isFresh(row) && !row.waits) await this.check(row);
  }

  /** No attempt has failed yet, now or earlier. */
  isFresh(row: FeedRow): boolean { return row.failures === 0 && !this.#context.memory.failed.has(row.remoteId); }

  /** False when nothing more can be read in this cycle. */
  async check({ remoteId }: FeedRow): Promise<boolean> {
    const { deps, owner, session, failures, stop, commit, progress } = this.#context;
    if (stop.aborted || failures.isBroken('state')) return false;
    if (this.#tried.has(remoteId)) return true;
    this.#tried.add(remoteId);
    const answer = await failures.attempt('state', remoteId, () => session.state(remoteId));
    if (answer) {
      await commit(() => deps.store.settle(owner, remoteId, answer.value));
      progress.committed = true;
    }
    return true;
  }
}
