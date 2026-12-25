import type { DatabaseSync } from 'node:sqlite';
import type { SecuritySignals } from '../domain/types.ts';

/** Everything the rule engine and the prompt read, for one message. */
export interface StoredSubject {
  accountId: string; accountAddress: string; subject: string; fromAddress: string | null; to: string[];
  bodyText: string; bodyMain: string; isBulk: boolean; hasAttachment: boolean; security: SecuritySignals;
}

export function loadSubject(db: DatabaseSync, messageId: number): StoredSubject | null {
  const row = db.prepare(`SELECT m.*, a.address AS account_address, EXISTS (SELECT 1 FROM attachments t WHERE t.message_id = m.id) AS has_attachment
    FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ?`).get(messageId);
  if (!row) return null;
  return {
    accountId: String(row['account_id']), accountAddress: String(row['account_address']), subject: String(row['subject']),
    fromAddress: row['from_address'] as string | null, to: JSON.parse(String(row['to_json'])) as string[],
    bodyText: String(row['body_text']), bodyMain: String(row['body_main']), isBulk: row['is_bulk'] === 1, hasAttachment: row['has_attachment'] === 1,
    security: JSON.parse(String(row['security_json'])) as SecuritySignals,
  };
}
