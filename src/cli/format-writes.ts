import type { DraftAttachment, OperationResult, RequestReceipt } from '../app/write-services.ts';
import { singleLine, unwrap } from '../content/boundary.ts';
import type { CliResultOf, WriteToolResult } from '../domain/contracts/write-schemas.ts';
import type { WrappedText } from '../domain/text.ts';
import { plain, plainLine, table, time } from './format.ts';

/** Text for a terminal about drafts, requests and the audit log. Every text of others is sanitized, as in `format.ts`. */

export const UNCLEAR_ADVICE = 'Look into the mailbox, also into Drafts, or into Kenotex, before you ask for it again.';
const isUnclear = ({ outcome }: { outcome: string | null }): boolean => outcome === 'unknown' || outcome === 'partial';
const advice = (rows: { outcome: string | null }[]): string[] => (rows.some(isUnclear) ? [`unknown, partial: Mailtrix cannot tell whether this was done. ${UNCLEAR_ADVICE}`] : []);

type DraftRow = WriteToolResult<'list_drafts'>['drafts'][number];
const warningsText = (warnings: DraftRow['warnings']): string[] => warnings.map(({ code, values }) => `! ${code}${values.length === 0 ? '' : `: ${values.map(plain).join(', ')}`}`);

export function draftsText({ drafts }: WriteToolResult<'list_drafts'>): string {
  if (drafts.length === 0) return 'No drafts.';
  return table([
    ['ID', 'ACCOUNT', 'KIND', 'STATE', 'SAVED', 'BY', 'CHANGED', 'SUBJECT'],
    ...drafts.map((d) => [d.id, d.account_id, d.kind, d.state, d.save_state ?? '-', d.created_by, time(d.updated_at), plain(d.subject)]),
  ]);
}

/** Numbered as `draft detach` counts them. */
export const attachmentLines = (files: readonly Pick<DraftAttachment, 'filename' | 'mimeType' | 'size' | 'sha256'>[]): string[] =>
  files.map(({ filename, mimeType, size, sha256 }, index) => `  ${index + 1}. ${plainLine(filename)} (${plainLine(mimeType)}, ${size} bytes, SHA-256 ${sha256.slice(0, 12)})`);

function attachmentsText({ id, attachments, attachments_state: state, attachments_error: error }: WriteToolResult<'get_draft'>): string[] {
  return [
    ...(attachments.length === 0 ? [] : ['Attachments:', ...attachmentLines(attachments.map(({ name, type, size, sha256 }) => ({ filename: plain(name), mimeType: plain(type), size, sha256 })))]),
    ...(state === 'wanted' ? ['The daemon still has to fetch the attachments of the original.'] : state === 'failed' ? [`The attachments of the original could not be fetched (${error}). Try again with: mailtrix draft attach-original ${id}`] : []),
  ];
}

export function draftText(draft: WriteToolResult<'get_draft'>): string {
  const { engine, fallback_reason: reason, save_state: saved } = draft;
  return [
    `Draft ${draft.id}, account ${draft.account_id}, ${draft.kind}${draft.message_id === null ? '' : ` of message ${draft.message_id}`}`,
    `State: ${draft.state}   Written by: ${engine === 'llm' ? 'a model' : engine === 'template' ? `nobody, these are the notes (${reason})` : engine === 'given' ? 'whoever made the draft' : 'not written yet'}   Made by: ${draft.created_by}`,
    ...(saved === null ? [] : [`At the mail provider: ${saved}`]),
    `To: ${draft.to.map(plain).join(', ')}`, ...(draft.cc.length > 0 ? [`Cc: ${draft.cc.map(plain).join(', ')}`] : []), `Subject: ${plain(draft.subject)}`,
    ...(draft.body_format === 'markdown' ? ['Format: Markdown, sent as HTML and as the text below'] : []), ...attachmentsText(draft), ...warningsText(draft.warnings), '', draft.body === null ? '(The daemon has not written it yet.)' : unwrap(draft.body as WrappedText),
  ].join('\n');
}

export function requestText({ approvalId, expiresAt }: RequestReceipt): string {
  return [`Nothing has happened yet. The request waits for your approval until ${time(expiresAt.getTime())}:`, `  mailtrix approval approve ${approvalId}`].join('\n');
}

export function approvalsText({ approvals }: WriteToolResult<'list_approvals'>): string {
  if (approvals.length === 0) return 'No requests.';
  const rows = table([
    ['ID', 'STATE', 'ACTION', 'ACCOUNT', 'BY', 'VALID UNTIL', 'WARNINGS', 'ABOUT'],
    ...approvals.map((a) => [
      a.id, a.outcome === null || a.outcome === a.state ? a.state : `${a.state} (${a.outcome})`, a.action, a.account_id, a.actor, time(a.expires_at), a.warnings.length,
      a.subject === null ? (a.message_id === null ? '-' : `message ${a.message_id}`) : plain(a.subject),
    ]),
  ]);
  return [rows, ...advice(approvals)].join('\n\n');
}

export function resultText({ outcome, refusedRecipients, sentCopy }: OperationResult): string {
  return [
    outcome === 'already_done' ? 'It was done already. Nothing was changed.' : 'Done.',
    ...(refusedRecipients.length > 0 ? ['The mail server refused these recipients. The others get the mail:', ...refusedRecipients.map((address) => `  ${singleLine(address, 320)}`)] : []),
    ...(sentCopy === 'failed' ? ['The mail was sent, but its copy could not be stored in Sent.'] : []),
  ].join('\n');
}

export function auditText({ entries, next_cursor: next }: CliResultOf<'audit list'>): string {
  if (entries.length === 0) return 'No entries.';
  const rows = table([
    ['ID', 'TIME', 'BY', 'EVENT', 'ACCOUNT', 'MESSAGE', 'OUTCOME', 'DETAILS'],
    ...entries.map((e) => [e.id, time(e.at), e.actor, e.event, e.account_id ?? '-', e.message_id ?? '-', e.outcome ?? '-', [
      ...(e.approval_id === null ? [] : [`request=${e.approval_id}`]), ...Object.entries(e.detail).map(([name, value]) => `${name}=${value}`),
    ].join(' ')]),
  ]);
  return [rows, ...advice(entries), ...(next === null ? [] : [`More: --cursor ${next}`])].join('\n\n');
}

export function verifiedText({ ok, covered_through: covered, uncovered, broken_at: broken }: CliResultOf<'audit verify'>): string {
  if (!ok) return `The audit log was changed. The first entry that does not fit is ${broken}.`;
  return `The audit log is intact${covered === null ? '' : ` up to entry ${covered}`}.${uncovered > 0 ? ` ${uncovered} newer ${uncovered === 1 ? 'entry is' : 'entries are'} covered by the next one.` : ''}`;
}
