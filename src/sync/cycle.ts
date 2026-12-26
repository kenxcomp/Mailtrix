import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { MailProviderAdapter } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import type { ImapAccountConfig } from '../domain/types.ts';
import { ingestMailbox, type Budget, type IngestContext } from './ingest.ts';
import type { Epoch, SyncDeps } from './ports.ts';
import { reconcileMailbox } from './reconcile.ts';

export interface CycleResult {
  stored: number;
  /** A limit or a stop ended the cycle early. Unless stopped, run the next one at once. */
  more: boolean;
}

/**
 * One cycle of one account over its own connection: first load every mailbox, then reconcile, so a message
 * that was moved between mailboxes is known in its new place before it disappears from the old one.
 */
export async function runSyncCycle(
  deps: SyncDeps, provider: MailProviderAdapter, account: ImapAccountConfig, credential: Secret,
  options: { signal: AbortSignal; stop?: AbortSignal; deadlineMs?: number },
): Promise<CycleResult> {
  const deadline = AbortSignal.timeout(options.deadlineMs ?? LIMITS.cycleDeadlineMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const budget: Budget = { messages: LIMITS.cycleMaxMessages, bytes: LIMITS.cycleMaxBytes, stored: 0, committed: 0 };
  const owner = { id: account.id, generation: account.generation };
  const session = await provider.connect(account, credential, signal);
  let graceful = false;
  try {
    const context: IngestContext = { deps, account, owner, session, budget, aborted: options.signal, stop: options.stop ?? options.signal };
    const loaded: { mailbox: { id: number; path: string }; epoch: Epoch }[] = [];
    const problems = new MailboxProblems(deps, owner);
    for (const mailbox of deps.store.mailboxes(account.id)) {
      const result = await problems.guard(mailbox, () => ingestMailbox(context, mailbox));
      if (result && !result.complete) { graceful = true; return { stored: budget.stored, more: true }; }
      if (result) loaded.push({ mailbox, epoch: result.epoch });
    }
    for (const { mailbox, epoch } of loaded) await problems.guard(mailbox, () => reconcileMailbox(deps, owner, session, mailbox, epoch));
    graceful = true;
    if (problems.error) throw problems.error;
    return { stored: budget.stored, more: false };
  } catch (error) {
    // Every batch is stored, so a slow connection that made progress simply goes on.
    if (deadline.aborted && !options.signal.aborted && budget.committed > 0) return { stored: budget.stored, more: true };
    throw deadline.aborted && !options.signal.aborted ? new MailtrixError('timeout', 'the sync took too long') : error;
  } finally {
    if (graceful && !signal.aborted) await session.close();
    else session.destroy();
  }
}

/** Keeps a problem of one mailbox away from the others. */
class MailboxProblems {
  error: MailtrixError | null = null;
  readonly #deps: SyncDeps;
  readonly #owner: { id: string; generation: string };
  constructor(deps: SyncDeps, owner: { id: string; generation: string }) { this.#deps = deps; this.#owner = owner; }

  async guard<T>(mailbox: { id: number }, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof MailtrixError)) throw error;
      // Removed from the account while it was being loaded.
      if (error.code === 'not_found') return null;
      // Anything else concerns the connection or the account.
      if (error.code !== 'mailbox_missing' && error.code !== 'protocol_error') throw error;
      await this.#deps.store.mailboxFailed(this.#owner, mailbox.id, error.code);
      // A mailbox that is gone does not make the account fail. An answer that makes no sense does.
      if (error.code === 'protocol_error') this.error ??= error;
      return null;
    }
  }
}
