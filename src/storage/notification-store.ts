import type { DatabaseSync } from 'node:sqlite';
import type { Severity } from '../domain/contracts/enums.ts';
import { acceptsSeverity, coversAccount, recordResult } from './channel-store.ts';
import type { Owner } from './writer.ts';

/** One row per channel that is enabled, covers the account and wants the severity. Call in the transaction that stores the triage result, so neither exists without the other. */
export function insertMessageNotifications(db: DatabaseSync, entry: { messageId: number; severity: Severity; muted: boolean; stormExempt: boolean; now: number }): void {
  if (entry.severity !== 'urgent' && entry.severity !== 'important') return;
  db.prepare(`INSERT OR IGNORE INTO notifications (dedup_key, account_id, message_id, thread_id, kind, severity, channel, state, reason, storm_exempt, created_at)
    SELECT 'message:' || m.id || ':' || c.id, m.account_id, m.id, m.thread_id, 'message', :severity, c.id, :state, :reason, :exempt, :now
    FROM messages m JOIN notifier_channels c ON ${coversAccount('m.account_id')} AND ${acceptsSeverity(':severity')} WHERE m.id = :id AND m.origin = 'live' ORDER BY c.id`).run({
    severity: entry.severity, state: entry.muted ? 'suppressed' : 'pending', reason: entry.muted ? 'muted' : null, exempt: entry.stormExempt ? 1 : 0, now: entry.now, id: entry.messageId,
  });
}

/** One notice per failure and channel, however often it is met in one generation, and whatever severity the channel wants. Call in the transaction that stores the failed state. */
export function insertAccountNotices(db: DatabaseSync, owner: Owner, now: number): void {
  db.prepare(`INSERT OR IGNORE INTO notifications (dedup_key, account_id, kind, severity, channel, state, created_at)
    SELECT :key || c.id, :account, 'system', 'important', c.id, 'pending', :now FROM notifier_channels c WHERE ${coversAccount(':account')} ORDER BY c.id`)
    .run({ key: authKey(owner), account: owner.id, now });
}
/**
 * The account works again, so what has not been sent yet about its login would be wrong. The notices of this generation also give up
 * their key: the next failure is a new one. A row that is still `sending` is therefore obsolete if it has to be claimed again.
 */
export function withdrawAccountNotices(db: DatabaseSync, owner: Owner): void {
  db.prepare("UPDATE notifications SET state = 'suppressed', reason = 'obsolete' WHERE account_id = ? AND kind = 'system' AND topic IS NULL AND state = 'pending'").run(owner.id);
  db.prepare("UPDATE notifications SET dedup_key = dedup_key || ':' || id WHERE account_id = :account AND kind = 'system' AND dedup_key = :key || channel")
    .run({ account: owner.id, key: authKey(owner) });
}
/** Followed by the channel. */
export const authKey = (owner: Owner) => `auth:${owner.id}:${owner.generation}:`;

/**
 * Rows that were `sending` may have been shown. They are sent once more, but only once (plan section 6.8).
 * Call before any work: at the start for all accounts, later for one with a new generation.
 */
export function recoverNotifications(db: DatabaseSync, accountId: string | null = null): void {
  const interrupted = "state = 'sending' AND (?1 IS NULL OR account_id = ?1)";
  const ended = db.prepare(`UPDATE notifications SET state = 'failed', reason = 'crash_exhausted' WHERE ${interrupted} AND crash_retried = 1 RETURNING channel`).all(accountId);
  for (const { channel } of ended) recordResult(db, String(channel), { state: 'failed', reason: 'crash_exhausted' });
  db.prepare(`UPDATE notifications SET state = 'pending', crash_retried = 1 WHERE ${interrupted}`).run(accountId);
}
