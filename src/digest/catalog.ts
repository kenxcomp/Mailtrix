import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import type { ParsedMessage } from '../domain/types.ts';

/** Records one mailing list message. Call in the transaction that stores the message, so it happens once. */
export function catalog(
  db: DatabaseSync, accountId: string, messageId: number, list: NonNullable<ParsedMessage['list']>,
  senderAddress: string | null, receivedAt: number,
): void {
  const row = db.prepare(`INSERT INTO subscriptions (account_id, list_key, display_name, sender_address, has_unsubscribe) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (account_id, list_key) DO UPDATE SET
      display_name = coalesce(excluded.display_name, display_name), sender_address = coalesce(excluded.sender_address, sender_address),
      has_unsubscribe = max(has_unsubscribe, excluded.has_unsubscribe)
    RETURNING id`).get(accountId, list.key, list.displayName, senderAddress, list.hasUnsubscribe ? 1 : 0);
  db.prepare('INSERT OR IGNORE INTO digest_entries (message_id, subscription_id, received_at) VALUES (?, ?, ?)').run(messageId, row!['id'] as number, receivedAt);
}

/** `yyyy-mm-dd` of the local calendar day. */
export function localDay(at: Date): string {
  return `${String(at.getFullYear()).padStart(4, '0')}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

/** Start (inclusive) and end (exclusive) of a local day, correct on days with a clock change. */
export function dayBounds(day: string): { start: number; end: number } {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const start = new Date(year, month - 1, date);
  if (localDay(start) !== day) throw new MailtrixError('invalid_input', 'not a calendar date');
  return { start: start.getTime(), end: new Date(year, month - 1, date + 1).getTime() };
}
