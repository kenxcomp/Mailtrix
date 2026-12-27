import type { DatabaseSync } from 'node:sqlite';
import type { SourceMessage } from '../compose/source.ts';
import { readSignals } from '../security/threat.ts';

const strings = (value: unknown): string[] => JSON.parse(String(value)) as string[];

/** The stored message, also when it is in no mailbox any more. */
export function readSource(db: DatabaseSync, id: number): SourceMessage | null {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (!row) return null;
  return {
    id, accountId: String(row['account_id']), contentKey: String(row['content_key']),
    fromName: row['from_name'] as string | null, fromAddress: row['from_address'] as string | null, replyTo: row['reply_to_address'] as string | null,
    to: strings(row['to_json']), cc: strings(row['cc_json']), subject: String(row['subject']), sentAt: row['sent_at'] as number | null, receivedAt: Number(row['received_at']),
    bodyText: String(row['body_text']), bodyMain: String(row['body_main']),
    attachments: db.prepare('SELECT filename FROM attachments WHERE message_id = ? ORDER BY position').all(id).map((r) => String(r['filename'] ?? '')),
    attachmentsCut: row['parse_status'] !== 'ok' && !String(row['content_key']).startsWith('full:'),
    messageIdHeader: row['message_id_header'] as string | null, references: row['references_json'] === null ? null : strings(row['references_json']),
    providerThread: row['provider_thread_id'] as string | null, security: readSignals(String(row['security_json'])),
  };
}

/** Where the message is now, the inbox first. `uidValidity` and `uid` mean something to the server only for IMAP, `remoteId` only elsewhere. */
export interface MessagePlace { mailbox: string; uidValidity: string; uid: number; /** Of the label or folder. */ remoteId: string | null }

/** By the rule for visible mail: of several epochs of one mailbox only the newest counts. */
export function messagePlaces(db: DatabaseSync, id: number): MessagePlace[] {
  return db.prepare(`SELECT b.path, e.uid_validity, e.remote_mailbox_id, l.uid FROM message_locations l JOIN mailbox_epochs e ON e.id = l.epoch_id JOIN mailboxes b ON b.id = e.mailbox_id
    WHERE l.message_id = ?1 AND l.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM message_locations l2 JOIN mailbox_epochs e2 ON e2.id = l2.epoch_id
      WHERE l2.message_id = ?1 AND e2.mailbox_id = e.mailbox_id AND e2.id > e.id)
    ORDER BY b.path <> 'INBOX', b.path, l.uid`).all(id).map((r) => ({ mailbox: String(r['path']), uidValidity: String(r['uid_validity']), uid: Number(r['uid']), remoteId: r['remote_mailbox_id'] as string | null }));
}

/** Whether Gmail said that the message is in the inbox when it was last asked. False also if that is not known. */
export function wasInInbox(db: DatabaseSync, accountId: string, remoteId: string): boolean {
  return db.prepare('SELECT 1 FROM mailboxes b JOIN remote_items i ON i.epoch_id = b.current_epoch_id WHERE b.account_id = ? AND i.remote_id = ? AND i.in_inbox = 1 LIMIT 1').get(accountId, remoteId) !== undefined;
}

/** An attachment as it was found when the message was stored. */
export interface StoredPart { filename: string | null; mimeType: string | null }
export function storedParts(db: DatabaseSync, id: number): { size: number; parts: StoredPart[] } {
  return {
    size: Number(db.prepare('SELECT size FROM messages WHERE id = ?').get(id)?.['size'] ?? 0),
    parts: db.prepare('SELECT filename, mime_type FROM attachments WHERE message_id = ? ORDER BY position').all(id).map((row) => ({ filename: row['filename'] as string | null, mimeType: row['mime_type'] as string | null })),
  };
}
