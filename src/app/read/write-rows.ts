import { wrapUntrusted } from '../../content/boundary.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { Warning, WriteToolResult } from '../../domain/contracts/write-schemas.ts';
import type { Approval, Draft, RequestReceipt } from '../write-services.ts';
import { wrapNullable } from './rows.ts';

/** Drafts and requests as MCP and `--json` show them. Everything that mail, a model or an agent may have written is wrapped. */

type DraftResult = WriteToolResult<'get_draft'>;
export type DraftRow = Omit<DraftResult, 'body'>;
export type ApprovalRow = WriteToolResult<'list_approvals'>['approvals'][number];

const wrapWarnings = (warnings: readonly Warning[]) => warnings.map(({ code, values }) => ({ code, values: values.map(wrapUntrusted) }));

export function toDraftRow(draft: Draft): DraftRow {
  return {
    id: draft.id, account_id: draft.accountId, kind: draft.kind, message_id: draft.messageId, state: draft.state, revision: draft.revision,
    to: draft.to.map(wrapUntrusted), cc: draft.cc.map(wrapUntrusted), subject: wrapUntrusted(draft.subject), engine: draft.engine, fallback_reason: draft.fallbackReason, created_by: draft.createdBy,
    save_to: draft.saveTo, save_state: draft.saveState, warnings: wrapWarnings(draft.warnings), created_at: draft.createdAt.getTime(), updated_at: draft.updatedAt.getTime(),
    body_format: draft.bodyFormat, attachments_state: draft.attachmentsState, attachments_error: draft.attachmentsError,
    attachments: draft.attachments.map(({ filename, mimeType, size, sha256 }) => ({ name: wrapUntrusted(filename), type: wrapUntrusted(mimeType), size, sha256 })),
  };
}

/** Never cut, because it is what would be sent. */
export function toDraftResult(draft: Draft): DraftResult { return { ...toDraftRow(draft), body: draft.body === null ? null : wrapUntrusted(draft.body) }; }

/** Without the hash: an agent must not learn what the user types. */
export function toApprovalRow(approval: Approval): ApprovalRow {
  return {
    id: approval.id, account_id: approval.accountId, action: approval.action, actor: approval.actor, state: approval.state, outcome: approval.outcome, message_id: approval.messageId, draft_id: approval.draftId,
    subject: wrapNullable(approval.subject, LIMITS.outSubject), recipient_count: approval.recipients.length, warnings: wrapWarnings(approval.warnings),
    created_at: approval.createdAt.getTime(), expires_at: approval.expiresAt.getTime(), decided_at: approval.decidedAt?.getTime() ?? null,
  };
}

export function toReceiptResult({ approvalId, expiresAt, warnings }: RequestReceipt): WriteToolResult<'send_draft'> {
  return { approval_id: approvalId, state: 'pending', expires_at: expiresAt.getTime(), warnings: wrapWarnings(warnings) };
}
