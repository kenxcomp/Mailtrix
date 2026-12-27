import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { CHANNEL_CONTENTS, type ChannelContent, type ChannelKind, type ChannelSeverity, type Severity } from '../domain/contracts/enums.ts';
import type { ChannelConfig, ChannelSettings } from '../domain/types.ts';

/** Condition on a row `c` of `notifier_channels`: it is enabled and covers the account that the SQL expression names. */
export const coversAccount = (account: string) =>
  `(c.enabled = 1 AND (c.account_ids IS NULL OR EXISTS (SELECT 1 FROM json_each(c.account_ids) WHERE value = ${account})))`;
/** Condition on `c`: it wants messages of this severity. Storm summaries and account problems ignore it. */
export const acceptsSeverity = (severity: string) => `(c.min_severity = 'important' OR ${severity} = 'urgent')`;

/** Whether a notification still belongs to the channel as it is set up now. */
export function isRouted(channel: ChannelConfig, notification: { kind: string; severity: Severity; accountId: string }): boolean {
  return channel.enabled && (channel.accountIds === null || channel.accountIds.includes(notification.accountId))
    && (notification.kind !== 'message' || channel.minSeverity === 'important' || notification.severity === 'urgent');
}

/** By id, `native` included. */
export function listChannels(db: DatabaseSync): ChannelConfig[] { return db.prepare('SELECT * FROM notifier_channels ORDER BY id').all().map(toChannel); }

export function getChannel(db: DatabaseSync, id: string): ChannelConfig | null {
  const row = db.prepare('SELECT * FROM notifier_channels WHERE id = ?').get(id);
  return row ? toChannel(row) : null;
}

export function insertChannel(db: DatabaseSync, channel: ChannelConfig, now: number): void {
  db.prepare('INSERT INTO notifier_channels (id, kind, credential_ref, enabled, min_severity, content, account_ids, config_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(channel.id, channel.kind, channel.credentialRef, channel.enabled ? 1 : 0, channel.minSeverity, channel.content, accountsJson(channel), JSON.stringify(channel.settings), now);
}

/**
 * What was waiting for the channel and no longer belongs to it is withdrawn in the same transaction. That is all mail
 * when the channel may show less than before. Storm summaries and account problems contain no mail text.
 */
export function updateChannel(db: DatabaseSync, channel: ChannelConfig): void {
  const before = getChannel(db, channel.id);
  if (before && CHANNEL_CONTENTS.indexOf(channel.content) < CHANNEL_CONTENTS.indexOf(before.content)) {
    db.prepare("UPDATE notifications SET state = 'suppressed', reason = 'obsolete' WHERE channel = ? AND kind = 'message' AND state IN ('pending', 'sending')").run(channel.id);
  }
  db.prepare('UPDATE notifier_channels SET enabled = ?, min_severity = ?, content = ?, account_ids = ? WHERE id = ?')
    .run(channel.enabled ? 1 : 0, channel.minSeverity, channel.content, accountsJson(channel), channel.id);
  withdraw(db, channel.id);
}

export function deleteChannel(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM notifier_channels WHERE id = ?').run(id);
  withdraw(db, id);
}

/** Interrupted deliveries too: a new channel with this id must never get old mail. A report goes if the channel covers none of its accounts any more. */
function withdraw(db: DatabaseSync, id: string): void {
  db.prepare(`UPDATE schedule_deliveries SET state = 'suppressed', reason = 'obsolete' WHERE channel = :id AND state IN ('pending', 'sending') AND NOT EXISTS (
    SELECT 1 FROM notifier_channels c JOIN schedule_sections s ON s.run_id = schedule_deliveries.run_id WHERE c.id = :id AND ${coversAccount('s.account_id')})`).run({ id });
  db.prepare(`UPDATE notifications SET state = 'suppressed', reason = 'obsolete' WHERE channel = :id AND state IN ('pending', 'sending') AND NOT EXISTS (
    SELECT 1 FROM notifier_channels c WHERE c.id = :id AND ${coversAccount('notifications.account_id')}
      AND (notifications.kind <> 'message' OR ${acceptsSeverity('notifications.severity')}))`).run({ id });
}

/** Part of the removal of an account: a later account with the same id must not inherit a permission. */
export function dropAccountFromChannels(db: DatabaseSync, accountId: string): void {
  db.prepare(`UPDATE notifier_channels SET account_ids = (SELECT json_group_array(value) FROM json_each(account_ids) WHERE value <> :id)
    WHERE EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = :id)`).run({ id: accountId });
}

export interface DeliveryResult { state: 'sent' | 'failed'; reason: string | null }

/** Call in the transaction that ends a delivery. Kept with the channel, so a later one with the same id starts without it. */
export function recordResult(db: DatabaseSync, id: string, { state, reason }: DeliveryResult): void {
  db.prepare('UPDATE notifier_channels SET last_result = ?, last_reason = ? WHERE id = ?').run(state, reason, id);
}

/** How the delivery of the channel that finished last ended, or null when there was none. */
export function lastResult(db: DatabaseSync, id: string): DeliveryResult | null {
  const row = db.prepare('SELECT last_result, last_reason FROM notifier_channels WHERE id = ? AND last_result IS NOT NULL').get(id);
  return row ? { state: row['last_result'] as DeliveryResult['state'], reason: row['last_reason'] as string | null } : null;
}

const accountsJson = ({ accountIds }: ChannelConfig) => (accountIds === null ? null : JSON.stringify(accountIds));

function toChannel(row: Record<string, SQLOutputValue>): ChannelConfig {
  const accounts = row['account_ids'] as string | null;
  return {
    id: String(row['id']), kind: row['kind'] as ChannelKind, credentialRef: row['credential_ref'] as string | null, enabled: row['enabled'] === 1,
    minSeverity: row['min_severity'] as ChannelSeverity, content: row['content'] as ChannelContent,
    accountIds: accounts === null ? null : JSON.parse(accounts) as string[], settings: JSON.parse(String(row['config_json'])) as ChannelSettings,
  };
}
