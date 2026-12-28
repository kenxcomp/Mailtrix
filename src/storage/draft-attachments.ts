import type { DatabaseSync } from 'node:sqlite';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { latestDeadline } from '../domain/deadline.ts';
import { addFile } from './attachment-files.ts';
import { writeAudit, type AuditActor } from './audit.ts';
import { fromSelection, type StoredDraft } from './drafts.ts';

/**
 * The files of a draft from now on, in this order. The only function that changes them: it raises the revision, so that a
 * request or save of the earlier ones is never taken for one of these. `settled`: nothing of the original is missing any more.
 */
export function setAttachments(db: DatabaseSync, actor: AuditActor, draft: StoredDraft, files: readonly AttachedFile[], change: { settled: boolean; selection?: StoredDraft['attachOriginal'] }, now: number): void {
  const selection = change.selection ?? draft.attachOriginal;
  const isOpen = !change.settled && (draft.attachmentsState === 'wanted' || draft.attachmentsState === 'failed');
  db.prepare('DELETE FROM draft_attachments WHERE draft_id = ?').run(draft.id);
  for (const [position, file] of files.entries()) {
    db.prepare('INSERT INTO draft_attachments (draft_id, position, file_id, source_position) VALUES (?, ?, ?, ?)').run(draft.id, position, addFile(db, draft.accountId, file, now), file.source_position);
  }
  const state = isOpen ? draft.attachmentsState : files.length > 0 ? 'ready' : 'none';
  db.prepare(`UPDATE drafts SET attach_original = ?, attachments_state = ?, attachments_error = ?, attachments_attempts = ?, attachments_not_before = CASE ? WHEN 1 THEN attachments_not_before END,
    revision = revision + 1, updated_at = ? WHERE id = ?`)
    .run(fromSelection(selection), state, isOpen ? draft.attachmentsError : null, isOpen ? draft.attachmentsAttempts : 0, isOpen ? 1 : 0, now, draft.id);
  writeAudit(db, {
    at: now, actor, event: 'draft.attached', accountId: draft.accountId, messageId: draft.messageId,
    detail: { draft: draft.id, revision: draft.revision + 1, files: files.length, bytes: files.reduce((sum, { size }) => sum + size, 0) },
  });
}

/** The next draft that waits for attachments of its original. Its text comes first. A time too far ahead is from before the clock was set back. */
export function nextWanted(db: DatabaseSync, accountId: string, now: number): string | null {
  const row = db.prepare(`SELECT id FROM drafts WHERE account_id = ? AND state = 'ready' AND attachments_state = 'wanted' AND (attachments_not_before IS NULL OR attachments_not_before <= ? OR attachments_not_before > ?)
    ORDER BY created_at, id LIMIT 1`).get(accountId, now, latestDeadline(now));
  return row ? String(row['id']) : null;
}

/** When the next fetch that failed is tried again, or null. */
export function nextWantedAt(db: DatabaseSync, accountId: string): number | null {
  const at = db.prepare("SELECT min(attachments_not_before) AS at FROM drafts WHERE account_id = ? AND state = 'ready' AND attachments_state = 'wanted'").get(accountId)!['at'];
  return at === null ? null : Number(at);
}

/** One more attempt has failed. Without a time for the next one it was the last. */
export function failFetch(db: DatabaseSync, draftId: string, code: ErrorCode, notBefore: number | null, now: number): void {
  db.prepare('UPDATE drafts SET attachments_state = ?, attachments_error = ?, attachments_attempts = attachments_attempts + 1, attachments_not_before = ?, updated_at = ? WHERE id = ?')
    .run(notBefore === null ? 'failed' : 'wanted', notBefore === null ? code : null, notBefore, now, draftId);
}

/** Has the daemon fetch these attachments of the original, in place of the ones chosen before. Raises the revision like every other change. */
export function wantOriginals(db: DatabaseSync, actor: AuditActor, draft: StoredDraft, selection: 'all' | number[], now: number): void {
  db.prepare("UPDATE drafts SET attach_original = ?, attachments_state = 'wanted', attachments_error = NULL, attachments_attempts = 0, attachments_not_before = NULL, revision = revision + 1, updated_at = ? WHERE id = ?")
    .run(fromSelection(selection), now, draft.id);
  writeAudit(db, { at: now, actor, event: 'draft.changed', accountId: draft.accountId, messageId: draft.messageId, detail: { draft: draft.id, revision: draft.revision + 1, engine: draft.engine } });
}
