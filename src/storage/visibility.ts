import type { DatabaseSync } from 'node:sqlite';

/**
 * SQL for plan section 5, "Visibility and unread". When a message has locations in several epochs of
 * one mailbox, only the newest of them counts. `m` is the alias of `messages` in the outer query.
 */
const liveLocation = `
  SELECT 1 FROM message_locations l JOIN mailbox_epochs e ON e.id = l.epoch_id
  WHERE l.message_id = m.id AND l.removed_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM message_locations l2 JOIN mailbox_epochs e2 ON e2.id = l2.epoch_id
    WHERE l2.message_id = l.message_id AND e2.mailbox_id = e.mailbox_id AND e2.id > e.id)`;

export const IS_VISIBLE = `EXISTS (${liveLocation})`;
/** Flagged by the user in a mailbox where it is visible. */
export const IS_FLAGGED = `EXISTS (${liveLocation} AND l.flagged = 1)`;
/** For a visible message. */
export const IS_READ = `EXISTS (${liveLocation} AND l.seen = 1)`;
export const IS_UNREAD = `(${IS_VISIBLE} AND NOT ${IS_READ})`;
/** Visible through the mailbox given as the parameter. */
export const IS_VISIBLE_IN_MAILBOX = `EXISTS (${liveLocation} AND e.mailbox_id = ?)`;

/** Receive time of the oldest message that is visible through this mailbox. */
export function oldestVisible(db: DatabaseSync, mailboxId: number): number | null {
  const row = db.prepare(`SELECT min(m.received_at) AS at FROM messages m
    WHERE m.id IN (SELECT l.message_id FROM message_locations l JOIN mailbox_epochs e ON e.id = l.epoch_id WHERE e.mailbox_id = ?)
      AND ${IS_VISIBLE_IN_MAILBOX}`).get(mailboxId, mailboxId);
  return (row?.['at'] ?? null) as number | null;
}
