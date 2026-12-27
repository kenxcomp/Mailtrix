import type { DatabaseSync } from 'node:sqlite';
import { parseContent, type RequestContent } from '../approval/content.ts';
import { previewText } from '../approval/preview.ts';
import { actionWarnings, mergeWarnings, messageWarnings } from '../approval/warnings.ts';
import type { SourceMessage } from '../compose/source.ts';
import type { Warning } from '../domain/contracts/write-schemas.ts';
import { getAccount } from '../storage/accounts.ts';
import type { RequestWithStatus } from '../storage/approvals.ts';
import { getDraft } from '../storage/drafts.ts';
import { readSource } from '../storage/source-messages.ts';
import { required } from './service-context.ts';
import type { Approval, ApprovalPreview } from './write-services.ts';

/** For lists. A request whose content cannot be read is listed without it. */
export function toApproval({ request, status }: RequestWithStatus): Approval {
  const parsed = parseContent(request);
  const draftId = parsed && 'draft_id' in parsed.content ? parsed.content.draft_id : null;
  return {
    id: request.id, accountId: request.account_id, action: request.action, actor: request.actor, state: status.state, outcome: status.outcome,
    messageId: request.target_message_id === null ? null : String(request.target_message_id), draftId, subject: request.subject,
    recipients: parsed?.recipients ?? [], warnings: parsed?.content.warnings ?? [],
    createdAt: new Date(request.created_at), expiresAt: new Date(request.expires_at), decidedAt: status.decidedAt === null ? null : new Date(status.decidedAt),
  };
}

/** `content` is that of the row whose hash was checked. Warnings are looked for once more, and new ones are added. */
export function toPreview(db: DatabaseSync, found: RequestWithStatus, content: RequestContent): ApprovalPreview {
  const { request, status } = found;
  const source = request.target_message_id === null ? null : readSource(db, request.target_message_id);
  const account = required(getAccount(db, request.account_id), 'account');
  const warnings = allWarnings(db, content, source);
  return {
    ...toApproval(found), warnings, payloadSha256: request.payload_sha256, html: 'text' in content.content ? content.content.html ?? null : null,
    text: previewText({
      request: content, id: request.id, account, actor: request.actor, state: status.state, createdAt: request.created_at, expiresAt: request.expires_at, source, warnings, payloadSha256: request.payload_sha256,
    }),
  };
}

/** Those of the request, and what is found now. Also shown in a chat. */
export const allWarnings = (db: DatabaseSync, content: RequestContent, source: SourceMessage | null): Warning[] => mergeWarnings(content.content.warnings, currentWarnings(db, content, source));

function currentWarnings(db: DatabaseSync, request: RequestContent, source: SourceMessage | null) {
  if (request.action !== 'send' && request.action !== 'forward') return source ? actionWarnings(request.action, source) : [];
  const { content, recipients } = request;
  return messageWarnings({
    kind: content.draft_kind, from: content.from, recipients, text: content.text, html: content.html ?? null, attachments: content.attachments ?? [], engine: content.engine, author: content.author, source,
    intent: getDraft(db, content.draft_id)?.intent ?? null,
  });
}
