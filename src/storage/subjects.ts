import type { DatabaseSync } from 'node:sqlite';
import type { Category, Priority, Severity } from '../domain/contracts/enums.ts';
import type { SecuritySignals } from '../domain/types.ts';
import { readSignals } from '../security/threat.ts';
import { threadFacts } from './thread-facts.ts';

/** Everything the rule engine and the prompt read, for one message. */
export interface StoredSubject {
  accountId: string; accountAddress: string; subject: string; fromName: string | null; fromAddress: string | null; to: string[];
  bodyText: string; bodyMain: string; isBulk: boolean; hasAttachment: boolean; security: SecuritySignals;
  priority: Priority | null; listKey: string | null;
  /** The highest stored severity of earlier messages in the thread. */
  threadSeverity: Severity | null;
  /** A visible message of the thread is flagged. */
  threadFlagged: boolean;
}

/** What was stored for the message, and the user's own word, which goes before it and before every rule. */
export function storedCategory(db: DatabaseSync, messageId: number): { category: Category | null; own: Category | null } {
  const row = db.prepare('SELECT category, user_category FROM triage_results WHERE message_id = ?').get(messageId);
  return { category: (row?.['category'] ?? null) as Category | null, own: (row?.['user_category'] ?? null) as Category | null };
}

export function loadSubject(db: DatabaseSync, messageId: number): StoredSubject | null {
  const row = db.prepare(`SELECT m.*, a.address AS account_address, EXISTS (SELECT 1 FROM attachments t WHERE t.message_id = m.id) AS has_attachment,
      (SELECT s.list_key FROM digest_entries d JOIN subscriptions s ON s.id = d.subscription_id WHERE d.message_id = m.id) AS list_key
    FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ?`).get(messageId);
  if (!row) return null;
  const thread = threadFacts(db, { id: messageId, threadId: Number(row['thread_id']), receivedAt: Number(row['received_at']) });
  return {
    accountId: String(row['account_id']), accountAddress: String(row['account_address']), subject: String(row['subject']),
    fromName: row['from_name'] as string | null, fromAddress: row['from_address'] as string | null, to: JSON.parse(String(row['to_json'])) as string[],
    bodyText: String(row['body_text']), bodyMain: String(row['body_main']), isBulk: row['is_bulk'] === 1, hasAttachment: row['has_attachment'] === 1,
    security: readSignals(String(row['security_json'])),
    priority: row['priority'] as Priority | null, listKey: row['list_key'] as string | null, threadSeverity: thread.severity, threadFlagged: thread.flagged,
  };
}
