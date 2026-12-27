import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { NotificationFailureReason } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { recordResult } from './channel-store.ts';

/** `dueTime` of a row, 0 when it need not wait. `:latest` is `latestDeadline`. */
export const DUE_AT = 'CASE WHEN not_before > :latest THEN 0 ELSE coalesce(not_before, 0) END';

/**
 * How a delivery goes on after it was claimed, the same for alerts and reports: both tables have these columns. Call every
 * method in a transaction. A row that a command withdrew meanwhile is not `sending` any more, and what ends later must not change it.
 */
export class DeliveryRows {
  readonly #db: DatabaseSync;
  readonly #table: 'notifications' | 'schedule_deliveries';
  constructor(db: DatabaseSync, table: 'notifications' | 'schedule_deliveries') { this.#db = db; this.#table = table; }

  sending(id: number): Record<string, SQLOutputValue> | undefined { return this.#db.prepare(`SELECT * FROM ${this.#table} WHERE id = ? AND state = 'sending'`).get(id); }

  take(id: number): void { this.#db.prepare(`UPDATE ${this.#table} SET state = 'sending', attempts = attempts + 1 WHERE id = ?`).run(id); }

  sent(id: number, now: number): void {
    const channel = this.sending(id)?.['channel'];
    if (channel === undefined) return;
    this.#db.prepare(`UPDATE ${this.#table} SET state = 'sent', reason = NULL, sent_at = ? WHERE id = ?`).run(now, id);
    recordResult(this.#db, String(channel), { state: 'sent', reason: null });
  }

  /** After a definite failure of the native channel: pending again until the attempts are used up. Returns how many were made, or null when that was the last. */
  failedNative(id: number): number | null {
    const attempts = Number(this.sending(id)?.['attempts'] ?? LIMITS.notifyMaxAttempts);
    const last = attempts >= LIMITS.notifyMaxAttempts;
    if (last) this.fail(id, 'delivery_failed');
    else this.#db.prepare(`UPDATE ${this.#table} SET state = 'pending', reason = NULL WHERE id = ? AND state = 'sending'`).run(id);
    return last ? null : attempts;
  }

  /** An outbound attempt failed in a way that may pass. The time of the next one is stored, so a restart does not shorten it. `askedMs` is what the service asked to wait. */
  retryLater(id: number, askedMs: number | null, now: number): void {
    const attempts = Number(this.sending(id)?.['attempts'] ?? LIMITS.channelMaxAttempts);
    if (attempts >= LIMITS.channelMaxAttempts) { this.fail(id, 'delivery_failed'); return; }
    const delay = Math.max(LIMITS.channelRetryDelaysMs[attempts - 1] ?? LIMITS.channelRetryDelaysMs.at(-1)!, askedMs ?? 0);
    this.#db.prepare(`UPDATE ${this.#table} SET state = 'pending', not_before = ? WHERE id = ? AND state = 'sending'`).run(now + delay, id);
  }

  /** Nothing was sent, so this was no attempt. */
  putBack(id: number, until: number | null): void {
    this.#db.prepare(`UPDATE ${this.#table} SET state = 'pending', attempts = max(0, attempts - 1), not_before = ? WHERE id = ? AND state = 'sending'`).run(until, id);
  }

  fail(id: number, reason: NotificationFailureReason): void {
    const channel = this.sending(id)?.['channel'];
    if (channel === undefined) return;
    this.#db.prepare(`UPDATE ${this.#table} SET state = 'failed', reason = ? WHERE id = ?`).run(reason, id);
    recordResult(this.#db, String(channel), { state: 'failed', reason });
  }

  /** Rows that were `sending` may have been shown. They are sent once more, but only once (plan 2, section 6.8). `where` narrows them, with its parameters. */
  recover(where = '1', ...params: string[]): void {
    const interrupted = `state = 'sending' AND (${where})`;
    const ended = this.#db.prepare(`UPDATE ${this.#table} SET state = 'failed', reason = 'crash_exhausted' WHERE ${interrupted} AND crash_retried = 1 RETURNING channel`).all(...params);
    for (const { channel } of ended) recordResult(this.#db, String(channel), { state: 'failed', reason: 'crash_exhausted' });
    this.#db.prepare(`UPDATE ${this.#table} SET state = 'pending', crash_retried = 1 WHERE ${interrupted}`).run(...params);
  }
}
