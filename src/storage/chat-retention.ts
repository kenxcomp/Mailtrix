import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';

/** What a chat leaves behind goes after a time (plan 4B, section 5). Runs before the clean-up of attachments, which then finds the files without a user. */
export function deleteOldChats(db: DatabaseSync, now: number): void {
  db.prepare('DELETE FROM chat_entries WHERE at < ?').run(now - LIMITS.chatEntryKeepMs);
  db.prepare("DELETE FROM chat_inbox WHERE state = 'done' AND received_at < ? AND NOT EXISTS (SELECT 1 FROM chat_confirmations c WHERE c.inbox_id = chat_inbox.id AND c.state = 'accepted')").run(now - LIMITS.chatInboxKeepMs);
  db.prepare("DELETE FROM chat_confirmations WHERE state IN ('finished','ended') AND decided_at < ?").run(now - LIMITS.confirmationKeepMs);
  db.prepare('DELETE FROM chat_files WHERE created_at < ?').run(now - LIMITS.chatUploadKeepMs);
  db.prepare('DELETE FROM chat_outbox WHERE created_at < ?').run(now - LIMITS.chatOutboxKeepMs);
}
