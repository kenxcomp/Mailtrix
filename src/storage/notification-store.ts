import type { DatabaseSync } from 'node:sqlite';
import { SEVERITIES, type NotificationFailureReason, type SecurityLevel, type Severity, type SuppressionReason } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { loadRulebook, type StoredRule } from './rulebook.ts';
import { loadSubject, type StoredSubject } from './subjects.ts';
import { IS_READ, IS_VISIBLE } from './visibility.ts';
import type { Owner, Writer } from './writer.ts';

/** Call in the transaction that stores the triage result, so neither exists without the other. */
export function insertMessageNotification(db: DatabaseSync, entry: { messageId: number; channel: string; severity: Severity; muted: boolean; stormExempt: boolean; now: number }): void {
  if (entry.severity !== 'urgent' && entry.severity !== 'important') return;
  db.prepare(`INSERT OR IGNORE INTO notifications (dedup_key, account_id, message_id, thread_id, kind, severity, channel, state, reason, storm_exempt, created_at)
    SELECT ?, account_id, id, thread_id, 'message', ?, ?, ?, ?, ?, ? FROM messages WHERE id = ? AND origin = 'live'`).run(
    `message:${entry.messageId}:${entry.channel}`, entry.severity, entry.channel, entry.muted ? 'suppressed' : 'pending',
    entry.muted ? 'muted' : null, entry.stormExempt ? 1 : 0, entry.now, entry.messageId,
  );
}

/** One notice per account generation. Call in the transaction that stores the failed state. */
export function insertAccountNotice(db: DatabaseSync, owner: Owner, channel: string, now: number): void {
  db.prepare(`INSERT OR IGNORE INTO notifications (dedup_key, account_id, kind, severity, channel, state, created_at)
    VALUES (?, ?, 'system', 'important', ?, 'pending', ?)`).run(authKey(owner), owner.id, channel, now);
}
const authKey = (owner: Owner) => `auth:${owner.id}:${owner.generation}`;

/**
 * Rows that were `sending` may have been shown. They are sent once more, but only once (plan section 6.8).
 * Call before any work: at the start for all accounts, later for one with a new generation.
 */
export function recoverNotifications(db: DatabaseSync, accountId: string | null = null): void {
  const interrupted = "state = 'sending' AND (?1 IS NULL OR account_id = ?1)";
  db.prepare(`UPDATE notifications SET state = 'failed', reason = 'crash_exhausted' WHERE ${interrupted} AND crash_retried = 1`).run(accountId);
  db.prepare(`UPDATE notifications SET state = 'pending', crash_retried = 1 WHERE ${interrupted}`).run(accountId);
}

interface Common { id: number; key: string; severity: Severity; accountId: string; accountLabel: string; createdAt: Date }
export type ClaimedNotification = Common & (
  | { kind: 'message'; subject: string; fromName: string | null; fromAddress: string | null; summary: string; level: SecurityLevel }
  | { kind: 'storm'; suppressed: number }
  | { kind: 'system'; problem: 'auth_failed' | 'credential_missing' });

export type ClaimResult = { kind: 'claimed'; notification: ClaimedNotification } | { kind: 'suppressed' } | null;

type IsMuted = (rules: StoredRule[], subject: StoredSubject) => boolean;

export class NotificationStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #now: () => Date;
  readonly #isMuted: IsMuted;
  constructor(db: DatabaseSync, writer: Writer, now: () => Date, isMuted: IsMuted) {
    this.#db = db; this.#writer = writer; this.#now = now; this.#isMuted = isMuted;
  }

  /** Takes the next due row and checks it against the state of this moment, in one transaction. */
  claim(owner: Owner): Promise<ClaimResult> {
    return this.#writer.run(owner, (): ClaimResult => {
      const now = this.#now().getTime();
      const row = this.#db.prepare(`SELECT n.*, a.label FROM notifications n JOIN accounts a ON a.id = n.account_id
        WHERE n.account_id = ? AND n.state = 'pending' AND (n.not_before IS NULL OR n.not_before <= ?) ORDER BY n.id LIMIT 1`).get(owner.id, now);
      if (!row) return null;
      const id = Number(row['id']);
      const common = { id, key: String(row['dedup_key']), severity: row['severity'] as Severity, accountId: owner.id, accountLabel: String(row['label']), createdAt: new Date(Number(row['created_at'])) };
      const suppress = (reason: SuppressionReason): ClaimResult => {
        this.#db.prepare("UPDATE notifications SET state = 'suppressed', reason = ? WHERE id = ?").run(reason, id);
        return { kind: 'suppressed' };
      };
      const take = (notification: ClaimedNotification): ClaimResult => {
        this.#db.prepare("UPDATE notifications SET state = 'sending', attempts = attempts + 1 WHERE id = ?").run(id);
        return { kind: 'claimed', notification };
      };

      if (row['kind'] === 'storm') return take({ ...common, kind: 'storm', suppressed: Number(row['suppressed_count']) });
      if (row['kind'] === 'system') {
        const state = this.#db.prepare('SELECT state FROM account_status WHERE account_id = ?').get(owner.id)?.['state'];
        if (common.key !== authKey(owner) || (state !== 'auth_failed' && state !== 'credential_missing')) return suppress('obsolete');
        return take({ ...common, kind: 'system', problem: state });
      }

      const messageId = Number(row['message_id']);
      const reason = this.#currentState(messageId) ?? this.#rate(owner.id, {
        threadId: Number(row['thread_id']), severity: common.severity, channel: String(row['channel']), exempt: row['storm_exempt'] === 1,
      }, now);
      if (reason) return suppress(reason);
      const message = this.#db.prepare(`SELECT m.subject, m.from_name, m.from_address, m.security_json, t.summary
        FROM messages m LEFT JOIN triage_results t ON t.message_id = m.id WHERE m.id = ?`).get(messageId)!;
      return take({
        ...common, kind: 'message', subject: String(message['subject']), fromName: message['from_name'] as string | null,
        fromAddress: message['from_address'] as string | null, summary: String(message['summary'] ?? ''),
        level: (JSON.parse(String(message['security_json'])) as { level: SecurityLevel }).level,
      });
    });
  }

  markSent(owner: Owner, id: number): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#db.prepare("UPDATE notifications SET state = 'sent', reason = NULL, sent_at = ? WHERE id = ?").run(this.#now().getTime(), id);
    });
  }

  /** After a definite failure: pending again until the attempts are used up. Returns how many were made, or null when that was the last. */
  markFailed(owner: Owner, id: number): Promise<number | null> {
    return this.#writer.run(owner, () => {
      const attempts = Number(this.#db.prepare('SELECT attempts FROM notifications WHERE id = ?').get(id)?.['attempts'] ?? LIMITS.notifyMaxAttempts);
      const last = attempts >= LIMITS.notifyMaxAttempts;
      const reason: NotificationFailureReason | null = last ? 'delivery_failed' : null;
      this.#db.prepare('UPDATE notifications SET state = ?, reason = ? WHERE id = ?').run(last ? 'failed' : 'pending', reason, id);
      return last ? null : attempts;
    });
  }

  /** When the next waiting row is due, or null. */
  nextDue(accountId: string): number | null {
    return (this.#db.prepare("SELECT min(coalesce(not_before, 0)) AS at FROM notifications WHERE account_id = ? AND state = 'pending'").get(accountId)?.['at'] ?? null) as number | null;
  }

  #currentState(messageId: number): SuppressionReason | null {
    const state = this.#db.prepare(`SELECT ${IS_VISIBLE} AS visible, ${IS_READ} AS seen FROM messages m WHERE m.id = ?`).get(messageId);
    if (state?.['visible'] !== 1) return 'not_visible';
    if (state['seen'] === 1) return 'already_read';
    return this.#isMuted(loadRulebook(this.#db).rules, loadSubject(this.#db, messageId)!) ? 'muted' : null;
  }

  /** Thread cooldown, then storm control. A row held back by the storm limit is added to the summary of its window. */
  #rate(accountId: string, row: { threadId: number; severity: Severity; channel: string; exempt: boolean }, now: number): SuppressionReason | null {
    const atLeast = SEVERITIES.slice(SEVERITIES.indexOf(row.severity));
    const recent = this.#db.prepare(`SELECT 1 FROM notifications WHERE account_id = ? AND thread_id = ? AND kind = 'message' AND channel = ? AND state = 'sent'
      AND sent_at > ? AND severity IN (${atLeast.map(() => '?').join(', ')})`).get(accountId, row.threadId, row.channel, now - LIMITS.threadCooldownMs, ...atLeast);
    if (recent) return 'thread_cooldown';
    if (row.exempt) return null;
    const window = Math.floor(now / LIMITS.stormWindowMs) * LIMITS.stormWindowMs;
    const sent = Number(this.#db.prepare(`SELECT count(*) AS n FROM notifications WHERE account_id = ? AND kind = 'message' AND channel = ? AND state = 'sent' AND sent_at >= ?`)
      .get(accountId, row.channel, window)?.['n']);
    if (sent < LIMITS.stormMaxPerWindow) return null;
    this.#db.prepare(`INSERT INTO notifications (dedup_key, account_id, kind, severity, channel, state, suppressed_count, not_before, created_at)
      VALUES (?, ?, 'storm', 'important', ?, 'pending', 1, ?, ?) ON CONFLICT (dedup_key) DO UPDATE SET suppressed_count = suppressed_count + 1`)
      .run(`storm:${accountId}:${window}`, accountId, row.channel, window + LIMITS.stormWindowMs, now);
    return 'storm';
  }
}
