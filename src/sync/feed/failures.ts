import { LIMITS } from '../../domain/contracts/limits.ts';
import type { ErrorCode } from '../../domain/contracts/enums.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { FeedContext } from './cycle.ts';

export type RequestKind = 'state' | 'source';

/** After so many failures in a row a trial request decides whether it is worth going on. */
const FAILURES_IN_A_ROW = 5;
/** Everything else, such as a refused login or a request to wait, is about the account. */
const ABOUT_ONE_REQUEST: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['network_error', 'timeout', 'tls_error', 'protocol_error']);

/**
 * Failed requests for single messages in one cycle. They do not stop the others, and they count for a message only
 * if the same kind of request succeeded for another one, because otherwise the server or the network is the cause.
 */
export class Failures {
  readonly #context: FeedContext;
  readonly #proven = new Set<RequestKind>();
  readonly #broken = new Set<RequestKind>();
  readonly #inARow = { state: 0, source: 0 };
  readonly #failed: Record<RequestKind, { remoteId: string; error: MailtrixError }[]> = { state: [], source: [] };

  constructor(context: FeedContext) { this.#context = context; }

  /** This kind of request does not work now, so no further message is tried with it. */
  isBroken(kind: RequestKind): boolean { return this.#broken.has(kind); }

  /** Null when the request failed. Throws what ends the whole cycle. */
  async attempt<T>(kind: RequestKind, remoteId: string, request: () => Promise<T>): Promise<{ value: T } | null> {
    const { failed } = this.#context.memory;
    try {
      const value = await request();
      this.#proven.add(kind);
      this.#inARow[kind] = 0;
      failed.delete(remoteId);
      return { value };
    } catch (error) {
      this.#failed[kind].push({ remoteId, error: this.#aboutOneRequest(error) });
      failed.add(remoteId);
      this.#inARow[kind] += 1;
      if (this.#inARow[kind] % FAILURES_IN_A_ROW === 0 && !(await this.#works(kind))) this.#broken.add(kind);
      return null;
    }
  }

  /** Counts what is proven. Returns the failure that ends the cycle when there is no proof. */
  async conclude(): Promise<MailtrixError | null> {
    const { deps, owner, account, commit } = this.#context;
    let unproven: MailtrixError | null = null;
    for (const kind of ['state', 'source'] as const) {
      const failed = this.#failed[kind];
      if (failed.length === 0) continue;
      if (!this.#proven.has(kind) && (this.#broken.has(kind) || !(await this.#works(kind)))) { unproven ??= failed[0]!.error; continue; }
      const giveUp = { limit: LIMITS.uidFailureLimit, placeholder: deps.placeholder(account), now: deps.now().getTime() };
      for (const { remoteId } of failed) await commit(() => deps.store.countFailure(owner, remoteId, giveUp));
    }
    return unproven;
  }

  /** Asks for a stored message and throws the answer away. */
  async #works(kind: RequestKind): Promise<boolean> {
    const { deps, session, account } = this.#context;
    const example = deps.store.example(account.id, this.#failed[kind].map(({ remoteId }) => remoteId), LIMITS.uidFailureLimit);
    if (!example) return false;
    try {
      if (kind === 'state') await session.state(example.remoteId);
      else await session.source(example.remoteId, example.size, LIMITS.sourceMaxBytes);
      this.#proven.add(kind);
      return true;
    } catch (error) {
      this.#aboutOneRequest(error);
      return false;
    }
  }

  #aboutOneRequest(error: unknown): MailtrixError {
    const { signal, deps } = this.#context;
    if (signal.aborted || !(error instanceof MailtrixError) || !ABOUT_ONE_REQUEST.has(error.code) || deps.refusesAccount(error)) throw error;
    return error;
  }
}
