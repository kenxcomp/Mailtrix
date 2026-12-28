/**
 * Frozen canonical forms (plan 3, section 8). Their UTF-8 bytes are what gets hashed, so nothing here can ever change:
 * a new form needs a new format name. The values are the stored ones, null where there is none.
 */
export interface ApprovalColumns {
  id: string; account_id: string; action: string; actor: string; target_message_id: number | null; target_key: string | null;
  recipients_json: string; subject: string | null; content_json: string; created_at: number; expires_at: number;
}
export function canonicalApproval(row: ApprovalColumns): string {
  return JSON.stringify([
    'mailtrix-approval-v1', row.id, row.account_id, row.action, row.actor, row.target_message_id, row.target_key,
    row.recipients_json, row.subject, row.content_json, row.created_at, row.expires_at,
  ]);
}

export interface AuditColumns {
  id: number; at: number; actor: string; event: string; account_id: string | null; message_id: number | null;
  approval_id: string | null; outcome: string | null; detail_json: string;
}
export function canonicalAudit(row: AuditColumns): string {
  return JSON.stringify(['mailtrix-audit-v1', row.id, row.at, row.actor, row.event, row.account_id, row.message_id, row.approval_id, row.outcome, row.detail_json]);
}
/** The text whose SHA-256 is the hash of the last of `rows`: the previous hash, every row since that has none, and the row itself. */
export const chainInput = (previousHash: string | null, rows: readonly AuditColumns[]): string => [previousHash ?? '', ...rows.map(canonicalAudit)].join('\n');

/** Of several requests that one code confirms, in the order in which they are carried out. The code is the start of the SHA-256 (plan 4B, section 6.8). */
export const canonicalBatch = (requests: readonly { id: string; payload_sha256: string }[]): string =>
  JSON.stringify(['mailtrix-chat-batch-v1', ...requests.map(({ id, payload_sha256 }) => [id, payload_sha256])]);
/** Of a change inside Mailtrix. `content` is that of `chat_confirmations.content_json`, and `id` that of the row. */
export const canonicalLocal = (kind: string, id: string, accountId: string | null, content: { value: unknown; replaces: string | null }): string =>
  JSON.stringify(['mailtrix-chat-local-v1', kind, id, accountId, content.value, content.replaces]);
