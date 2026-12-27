import type { DatabaseSync } from 'node:sqlite';

/** The files that a stored message names, in the same words as their rows. */
const names = (content: string, path: string) => `EXISTS (SELECT 1 FROM json_each(${content}, '${path}') a WHERE json_extract(a.value, '$.sha256') = f.sha256
  AND json_extract(a.value, '$.filename') = f.filename AND json_extract(a.value, '$.mime_type') = f.mime_type AND json_extract(a.value, '$.origin') = f.origin)`;

/**
 * Deletes the rows that nothing uses any more: no draft, no chat into which the file was sent, no request that somebody can still approve, and no operation of
 * the account that has not ended. The bytes go in a transaction of their own, after this one was committed.
 */
export function deleteUnusedFiles(db: DatabaseSync, now: number): number {
  return Number(db.prepare(`DELETE FROM attachment_files AS f WHERE NOT EXISTS (SELECT 1 FROM draft_attachments d WHERE d.file_id = f.id) AND NOT EXISTS (SELECT 1 FROM chat_files c WHERE c.file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM approval_requests q LEFT JOIN approval_decisions x ON x.request_id = q.id LEFT JOIN operations o ON o.approval_id = q.id
      WHERE q.account_id = f.account_id AND q.action IN ('send','forward') AND ((x.request_id IS NULL AND q.expires_at > ?) OR o.state IN ('pending','running')) AND ${names('q.content_json', '$.attachments')})
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.account_id = f.account_id AND o.kind = 'save_draft' AND o.state IN ('pending','running') AND ${names('o.params_json', '$.content.attachments')})`).run(now).changes);
}

/** What a draft or something that still waits needs, with its digest and size. */
export function neededFiles(db: DatabaseSync, now: number): { sha256: string; size: number }[] {
  return db.prepare(`SELECT DISTINCT f.sha256, f.size FROM draft_attachments d JOIN attachment_files f ON f.id = d.file_id
    UNION SELECT json_extract(a.value, '$.sha256'), json_extract(a.value, '$.size') FROM approval_requests q LEFT JOIN approval_decisions x ON x.request_id = q.id, json_each(q.content_json, '$.attachments') a
      WHERE q.action IN ('send','forward') AND x.request_id IS NULL AND q.expires_at > ?`).all(now).map((row) => ({ sha256: String(row['sha256']), size: Number(row['size']) }));
}
