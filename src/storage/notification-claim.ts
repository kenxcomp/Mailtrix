import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  SEVERITIES, type Category, type NotificationFailureReason, type OAuthProviderKind, type SecurityLevel, type Severity, type SuppressionReason,
} from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { NoticeTopic } from '../domain/contracts/writes.ts';
import { latestDeadline } from '../domain/deadline.ts';
import type { ChannelConfig } from '../domain/types.ts';
import { writeAudit } from './audit.ts';
import { hasOpenRequest } from './approvals.ts';
import { getChannel, isRouted, recordResult } from './channel-store.ts';
import type { NoticeFacts } from './notices.ts';
import { authKey } from './notification-store.ts';
import { loadRulebook, type StoredRule } from './rulebook.ts';
import { loadSubject, type StoredSubject } from './subjects.ts';
import { IS_READ, IS_VISIBLE } from './visibility.ts';
import type { Owner, Writer } from './writer.ts';

interface Common { id: number; key: string; severity: Severity; accountId: string; accountLabel: string; createdAt: Date }
export type ClaimedNotification = Common & (
  | { kind: 'message'; subject: string; fromName: string | null; fromAddress: string | null; summary: string; level: SecurityLevel }
  | { kind: 'storm'; suppressed: number }
  | ({ kind: 'topic'; topic: NoticeTopic } & NoticeFacts)
  | { kind: 'system'; problem: 'auth_failed' | 'credential_missing'; provider: 'imap' | OAuthProviderKind });

/** `channel` is the setup under which the text is made. */
export type ClaimResult = { kind: 'claimed'; notification: ClaimedNotification; channel: ChannelConfig } | { kind: 'suppressed' } | null;

/** `dueTime` of a row, 0 when it need not wait. `:latest` is `latestDeadline`. */
const DUE_AT = 'CASE WHEN not_before > :latest THEN 0 ELSE coalesce(not_before, 0) END';

type IsMuted = (rules: StoredRule[], subject: StoredSubject, category: Category | null) => boolean;

export class NotificationStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #now: () => Date;
  readonly #isMuted: IsMuted;
  constructor(db: DatabaseSync, writer: Writer, now: () => Date, isMuted: IsMuted) {
    this.#db = db; this.#writer = writer; this.#now = now; this.#isMuted = isMuted;
  }

  /** Takes the next due row of one channel and checks it against the state of this moment, in one transaction. */
  claim(owner: Owner, channelId: string): Promise<ClaimResult> {
    return this.#writer.run(owner, (): ClaimResult => {
      const now = this.#now().getTime();
      const row = this.#db.prepare(`SELECT n.*, a.label, a.provider FROM notifications n JOIN accounts a ON a.id = n.account_id
        WHERE n.account_id = :account AND n.channel = :channel AND n.state = 'pending' AND ${DUE_AT} <= :now ORDER BY n.id LIMIT 1`)
        .get({ account: owner.id, channel: channelId, now, latest: latestDeadline(now) });
      if (!row) return null;
      const id = Number(row['id']);
      const common = { id, key: String(row['dedup_key']), severity: row['severity'] as Severity, accountId: owner.id, accountLabel: String(row['label']), createdAt: new Date(Number(row['created_at'])) };
      const suppress = (reason: SuppressionReason): ClaimResult => {
        this.#db.prepare("UPDATE notifications SET state = 'suppressed', reason = ? WHERE id = ?").run(reason, id);
        return { kind: 'suppressed' };
      };
      const channel = getChannel(this.#db, channelId);
      if (!channel || !isRouted(channel, { ...common, kind: String(row['kind']) })) return suppress('obsolete');
      const take = (notification: ClaimedNotification): ClaimResult => {
        this.#db.prepare("UPDATE notifications SET state = 'sending', attempts = attempts + 1 WHERE id = ?").run(id);
        return { kind: 'claimed', notification, channel };
      };

      if (row['kind'] === 'storm') return take({ ...common, kind: 'storm', suppressed: Number(row['suppressed_count']) });
      if (row['topic'] !== null) {
        const topic = row['topic'] as NoticeTopic;
        if (topic === 'approval_waiting' && !hasOpenRequest(this.#db, owner.id, now)) return suppress('obsolete');
        return take({ ...common, kind: 'topic', topic, ...JSON.parse(String(row['topic_json'])) as NoticeFacts });
      }
      if (row['kind'] === 'system') {
        const state = this.#db.prepare('SELECT state FROM account_status WHERE account_id = ?').get(owner.id)?.['state'];
        if (common.key !== authKey(owner) + channelId || (state !== 'auth_failed' && state !== 'credential_missing')) return suppress('obsolete');
        return take({ ...common, key: this.#noticeId(owner.id, common.key), kind: 'system', problem: state, provider: row['provider'] as 'imap' | OAuthProviderKind });
      }

      const messageId = Number(row['message_id']);
      const reason = this.#currentState(messageId) ?? this.#rate(owner.id, {
        threadId: Number(row['thread_id']), severity: common.severity, channel: channelId, exempt: row['storm_exempt'] === 1,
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

  /**
   * The last check, directly before a request to an outbound channel. False when the channel changed since the claim:
   * then nothing may be sent, and the row is claimed again under the new setup.
   */
  authorize(owner: Owner, id: number, claimed: ChannelConfig): Promise<boolean> {
    return this.#writer.run(owner, () => {
      const row = this.#sending(id);
      if (!row) return false;
      const channel = getChannel(this.#db, claimed.id);
      const same = channel !== null && channel.credentialRef === claimed.credentialRef && channel.content === claimed.content
        && isRouted(channel, { kind: String(row['kind']), severity: row['severity'] as Severity, accountId: owner.id });
      if (!same) { this.#wait(id, null); return false; }
      writeAudit(this.#db, {
        at: this.#now().getTime(), actor: 'daemon', event: 'channel.request', accountId: owner.id,
        detail: { channel: channel.id, kind: channel.kind, content: channel.content, notification: id },
      });
      return true;
    });
  }

  markSent(owner: Owner, id: number): Promise<void> {
    return this.#writer.run(owner, () => {
      const channel = this.#sending(id)?.['channel'];
      if (channel === undefined) return;
      this.#db.prepare("UPDATE notifications SET state = 'sent', reason = NULL, sent_at = ? WHERE id = ?").run(this.#now().getTime(), id);
      recordResult(this.#db, String(channel), { state: 'sent', reason: null });
    });
  }

  /** After a definite failure of the native channel: pending again until the attempts are used up. Returns how many were made, or null when that was the last. */
  markFailed(owner: Owner, id: number): Promise<number | null> {
    return this.#writer.run(owner, () => {
      const attempts = Number(this.#sending(id)?.['attempts'] ?? LIMITS.notifyMaxAttempts);
      const last = attempts >= LIMITS.notifyMaxAttempts;
      if (last) this.#fail(id, 'delivery_failed');
      else this.#db.prepare("UPDATE notifications SET state = 'pending', reason = NULL WHERE id = ? AND state = 'sending'").run(id);
      return last ? null : attempts;
    });
  }

  /** An outbound attempt failed in a way that may pass. The time of the next one is stored, so a restart does not shorten it. */
  retryLater(owner: Owner, id: number, askedMs: number | null): Promise<void> {
    return this.#writer.run(owner, () => {
      const attempts = Number(this.#sending(id)?.['attempts'] ?? LIMITS.channelMaxAttempts);
      if (attempts >= LIMITS.channelMaxAttempts) { this.#fail(id, 'delivery_failed'); return; }
      const delay = Math.max(LIMITS.channelRetryDelaysMs[attempts - 1] ?? LIMITS.channelRetryDelaysMs.at(-1)!, askedMs ?? 0);
      this.#db.prepare("UPDATE notifications SET state = 'pending', not_before = ? WHERE id = ? AND state = 'sending'").run(this.#now().getTime() + delay, id);
    });
  }

  /** Nothing was sent, so this was no attempt. */
  postpone(owner: Owner, id: number, waitMs: number): Promise<void> {
    return this.#writer.run(owner, () => { this.#wait(id, this.#now().getTime() + waitMs); });
  }

  reject(owner: Owner, id: number, reason: NotificationFailureReason): Promise<void> {
    return this.#writer.run(owner, () => { this.#fail(id, reason); });
  }

  /** When the next waiting row of the channel is due, or null. */
  nextDue(accountId: string, channelId: string): number | null {
    return (this.#db.prepare(`SELECT min(${DUE_AT}) AS at FROM notifications WHERE account_id = :account AND channel = :channel AND state = 'pending'`)
      .get({ account: accountId, channel: channelId, latest: latestDeadline(this.#now().getTime()) })?.['at'] ?? null) as number | null;
  }

  /** Every failure of one generation has an id of its own, because a receiver may drop one that it knows already. */
  #noticeId(accountId: string, key: string): string {
    const earlier = Number(this.#db.prepare("SELECT count(*) AS n FROM notifications WHERE account_id = ?1 AND kind = 'system' AND substr(dedup_key, 1, length(?2) + 1) = ?2 || ':'").get(accountId, key)!['n']);
    return earlier === 0 ? key : `${key}:${earlier + 1}`;
  }

  /** The row, unless a command withdrew it meanwhile. What ends later must not change it any more. */
  #sending(id: number): Record<string, SQLOutputValue> | undefined { return this.#db.prepare("SELECT * FROM notifications WHERE id = ? AND state = 'sending'").get(id); }
  #fail(id: number, reason: NotificationFailureReason): void {
    const channel = this.#sending(id)?.['channel'];
    if (channel === undefined) return;
    this.#db.prepare("UPDATE notifications SET state = 'failed', reason = ? WHERE id = ?").run(reason, id);
    recordResult(this.#db, String(channel), { state: 'failed', reason });
  }
  #wait(id: number, until: number | null): void {
    this.#db.prepare("UPDATE notifications SET state = 'pending', attempts = max(0, attempts - 1), not_before = ? WHERE id = ? AND state = 'sending'").run(until, id);
  }

  #currentState(messageId: number): SuppressionReason | null {
    const state = this.#db.prepare(`SELECT ${IS_VISIBLE} AS visible, ${IS_READ} AS seen FROM messages m WHERE m.id = ?`).get(messageId);
    if (state?.['visible'] !== 1) return 'not_visible';
    if (state['seen'] === 1) return 'already_read';
    const category = (this.#db.prepare('SELECT category FROM triage_results WHERE message_id = ?').get(messageId)?.['category'] ?? null) as Category | null;
    return this.#isMuted(loadRulebook(this.#db).rules, loadSubject(this.#db, messageId)!, category) ? 'muted' : null;
  }

  /** Thread cooldown, then storm control. Both look at a span with two ends, as the clock may have been set back. A row held back by the storm limit is added to the summary of its window. */
  #rate(accountId: string, row: { threadId: number; severity: Severity; channel: string; exempt: boolean }, now: number): SuppressionReason | null {
    const atLeast = SEVERITIES.slice(SEVERITIES.indexOf(row.severity));
    const recent = this.#db.prepare(`SELECT 1 FROM notifications WHERE account_id = ? AND thread_id = ? AND kind = 'message' AND channel = ? AND state = 'sent'
      AND sent_at > ? AND sent_at < ? AND severity IN (${atLeast.map(() => '?').join(', ')})`)
      .get(accountId, row.threadId, row.channel, now - LIMITS.threadCooldownMs, now + LIMITS.threadCooldownMs, ...atLeast);
    if (recent) return 'thread_cooldown';
    if (row.exempt) return null;
    const window = Math.floor(now / LIMITS.stormWindowMs) * LIMITS.stormWindowMs;
    const sent = Number(this.#db.prepare(`SELECT count(*) AS n FROM notifications WHERE account_id = ? AND kind = 'message' AND channel = ? AND state = 'sent' AND sent_at >= ? AND sent_at < ?`)
      .get(accountId, row.channel, window, window + LIMITS.stormWindowMs)?.['n']);
    if (sent < LIMITS.stormMaxPerWindow) return null;
    this.#db.prepare(`INSERT INTO notifications (dedup_key, account_id, kind, severity, channel, state, suppressed_count, not_before, created_at)
      VALUES (?, ?, 'storm', 'important', ?, 'pending', 1, ?, ?) ON CONFLICT (dedup_key) DO UPDATE SET suppressed_count = suppressed_count + 1`)
      .run(`storm:${accountId}:${window}:${row.channel}`, accountId, row.channel, window + LIMITS.stormWindowMs, now);
    return 'storm';
  }
}
