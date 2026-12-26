import type { DatabaseSync } from 'node:sqlite';
import type { ParsedMessage, SecuritySignals } from '../domain/types.ts';
import { catalog } from '../digest/catalog.ts';

export interface NewMessage {
  contentKey: string; receivedAt: number; size: number; origin: 'live' | 'backfill';
  parsed: ParsedMessage; inReplyTo: string | null; security: SecuritySignals;
  /** Set for accounts with a change feed. The provider's thread alone decides then, and mail without one starts its own. */
  providerThread?: { id: string | null };
}

/** Inserts the message with everything derived from it, unless the account already has this content. */
export function insertMessage(db: DatabaseSync, accountId: string, message: NewMessage): { id: number; isNew: boolean } {
  const known = db.prepare('SELECT id FROM messages WHERE account_id = ? AND content_key = ?').get(accountId, message.contentKey);
  if (known) return { id: Number(known['id']), isNew: false };
  const { parsed } = message;
  const threadId = resolveThread(db, accountId, message);
  const id = Number(db.prepare(`INSERT INTO messages (account_id, content_key, thread_id, message_id_header, subject, from_name, from_address,
      to_json, cc_json, sent_at, received_at, size, body_text, body_main, parse_status, origin, is_bulk, security_json,
      provider_thread_id, priority, reply_to_address, references_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    accountId, message.contentKey, threadId, parsed.messageIdHeader, parsed.subject, parsed.fromName, parsed.fromAddress,
    JSON.stringify(parsed.to), JSON.stringify(parsed.cc), parsed.sentAt?.getTime() ?? null, message.receivedAt, message.size,
    parsed.bodyText, parsed.bodyMain, parsed.status, message.origin, parsed.isBulk ? 1 : 0, JSON.stringify(message.security),
    message.providerThread?.id ?? null, parsed.priority, parsed.replyToAddress, JSON.stringify(parsed.references),
  ).lastInsertRowid);
  const reference = db.prepare('INSERT OR IGNORE INTO message_refs (account_id, ref, message_id) VALUES (?, ?, ?)');
  for (const ref of parsed.references) reference.run(accountId, ref, id);
  const attachment = db.prepare('INSERT INTO attachments (message_id, position, filename, mime_type, size) VALUES (?, ?, ?, ?, ?)');
  parsed.attachments.forEach((a, position) => attachment.run(id, position, a.filename, a.mimeType, a.size));
  if (parsed.list) catalog(db, accountId, id, parsed.list, parsed.fromAddress, message.receivedAt);
  db.prepare("INSERT INTO triage_jobs (message_id, state) VALUES (?, 'pending')").run(id);
  return { id, isNew: true };
}

/** Plan section 5, "Threads". Existing threads never merge. */
function resolveThread(db: DatabaseSync, accountId: string, message: NewMessage): number {
  if (message.providerThread) {
    const { id } = message.providerThread;
    const row = id === null ? undefined : db.prepare('SELECT thread_id FROM messages WHERE account_id = ? AND provider_thread_id = ? LIMIT 1').get(accountId, id);
    return row ? touch(db, Number(row['thread_id']), message.receivedAt) : newThread(db, accountId, message.receivedAt);
  }
  const own = message.parsed.messageIdHeader;
  const byHeader = db.prepare('SELECT thread_id FROM messages WHERE account_id = ? AND message_id_header = ? ORDER BY id LIMIT 1');
  for (const ref of nearestFirst(message.parsed.references, message.inReplyTo)) {
    if (ref === own) continue;
    const row = byHeader.get(accountId, ref);
    if (row) return touch(db, Number(row['thread_id']), message.receivedAt);
  }
  // A mail that reuses a known Message-ID must not be pulled into the thread that refers to the real one.
  if (own !== null && !byHeader.get(accountId, own)) {
    const row = db.prepare(`SELECT min(m.thread_id) AS thread_id FROM message_refs r JOIN messages m ON m.id = r.message_id
      WHERE r.account_id = ? AND r.ref = ?`).get(accountId, own);
    if (typeof row?.['thread_id'] === 'number') return touch(db, row['thread_id'], message.receivedAt);
  }
  return newThread(db, accountId, message.receivedAt);
}

function newThread(db: DatabaseSync, accountId: string, at: number): number {
  return Number(db.prepare('INSERT INTO threads (account_id, last_message_at) VALUES (?, ?)').run(accountId, at).lastInsertRowid);
}

/** `References` from last to first, then `In-Reply-To`, which is null when `References` contained it. */
export function nearestFirst(references: readonly string[], inReplyTo: string | null): string[] {
  // The stored list ends with In-Reply-To when it is not null.
  const order = [...references].reverse();
  return inReplyTo === null ? order : [...order.filter((r) => r !== inReplyTo), inReplyTo];
}

function touch(db: DatabaseSync, threadId: number, at: number): number {
  db.prepare('UPDATE threads SET last_message_at = max(last_message_at, ?) WHERE id = ?').run(at, threadId);
  return threadId;
}
