import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Category, Severity } from '../domain/contracts/enums.ts';
import type { MailHead, MailRow } from '../schedule/items.ts';
import { readSignals } from '../security/threat.ts';
import { IS_UNREAD, IS_VISIBLE } from './visibility.ts';

/** What is new for one schedule. `above`: only mail that was stored after this one. `since`: only mail received from then on. */
export interface MailWindow { above: number; since: number; upto: number }

const COLUMNS = `m.id, m.subject, m.from_name, m.from_address, m.received_at, m.is_bulk, m.security_json, r.category, r.user_category, r.severity,
  (SELECT d.subscription_id FROM digest_entries d WHERE d.message_id = m.id) AS list_id`;
const TABLES = 'messages m LEFT JOIN triage_results r ON r.message_id = m.id';
const NEWEST_FIRST = 'm.received_at DESC, m.id DESC';

function toMail(row: Record<string, SQLOutputValue>): MailRow {
  return {
    id: Number(row['id']), subject: String(row['subject']), fromName: row['from_name'] as string | null, fromAddress: row['from_address'] as string | null,
    receivedAt: Number(row['received_at']), isBulk: row['is_bulk'] === 1, security: readSignals(String(row['security_json'])),
    category: row['category'] as Category | null, ownCategory: row['user_category'] as Category | null, severity: row['severity'] as Severity | null, listId: row['list_id'] as number | null,
  };
}

/** The order in which mail was stored is that of `messages.id`, which only grows. 0 without mail. */
export function highestMessageId(db: DatabaseSync, accountId: string): number {
  return Number(db.prepare('SELECT coalesce(max(id), 0) AS id FROM messages WHERE account_id = ?').get(accountId)!['id']);
}

/** Visible mail of the window, newest first. */
export function mailInWindow(db: DatabaseSync, accountId: string, { above, since, upto }: MailWindow): MailRow[] {
  return db.prepare(`SELECT ${COLUMNS} FROM ${TABLES} WHERE m.account_id = ? AND m.id > ? AND m.id <= ? AND m.received_at >= ? AND ${IS_VISIBLE} ORDER BY ${NEWEST_FIRST}`)
    .all(accountId, above, upto, since).map(toMail);
}

/** Newest first. */
export function unreadMail(db: DatabaseSync, accountId: string, since: number): MailRow[] {
  return db.prepare(`SELECT ${COLUMNS} FROM ${TABLES} WHERE m.account_id = ? AND m.received_at >= ? AND ${IS_UNREAD} ORDER BY ${NEWEST_FIRST}`).all(accountId, since).map(toMail);
}

/**
 * Personal mail to the account from somebody else that is the newest of its thread, visible, received in this time and not
 * answered. An answer is seen in a synced folder, where it is then the newest of the thread, or was sent by Mailtrix.
 */
export function unansweredMail(db: DatabaseSync, accountId: string, received: { from: number; to: number }): MailRow[] {
  return db.prepare(`SELECT ${COLUMNS} FROM ${TABLES} JOIN accounts a ON a.id = m.account_id
    WHERE m.account_id = ? AND m.received_at BETWEEN ? AND ? AND m.is_bulk = 0 AND ${IS_VISIBLE}
      AND m.from_address IS NOT NULL AND lower(m.from_address) <> lower(a.address) AND EXISTS (SELECT 1 FROM json_each(m.to_json) WHERE lower(value) = lower(a.address))
      AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.thread_id = m.thread_id AND (n.received_at, n.id) > (m.received_at, m.id))
      AND NOT EXISTS (SELECT 1 FROM operations o JOIN messages s ON s.id = o.message_id
        WHERE o.account_id = m.account_id AND o.kind = 'send' AND o.state = 'done' AND s.thread_id = m.thread_id AND (s.id = m.id OR o.finished_at >= m.received_at))
    ORDER BY ${NEWEST_FIRST}`).all(accountId, received.from, received.to).map(toMail);
}

/** By id. */
export function mailBodies(db: DatabaseSync, ids: readonly number[]): Map<number, string> {
  return new Map(db.prepare('SELECT id, body_main FROM messages WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map((r) => [Number(r['id']), String(r['body_main'])]));
}

/** Who wrote what, for mail that a stored section names. Mail that is gone is left out. */
export function mailHeads(db: DatabaseSync, accountId: string, ids: readonly number[]): Map<number, MailHead> {
  return new Map(db.prepare('SELECT id, subject, from_name, from_address, security_json FROM messages WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))').all(accountId, JSON.stringify(ids))
    .map((r) => [Number(r['id']), { subject: String(r['subject']), fromName: r['from_name'] as string | null, fromAddress: r['from_address'] as string | null, security: readSignals(String(r['security_json'])) }]));
}

/** What a mailing list calls itself, or its key. Untrusted. */
export function listNames(db: DatabaseSync, accountId: string, ids: readonly number[]): Map<number, string> {
  return new Map(db.prepare('SELECT id, coalesce(display_name, list_key) AS name FROM subscriptions WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))').all(accountId, JSON.stringify(ids))
    .map((r) => [Number(r['id']), String(r['name'])]));
}
