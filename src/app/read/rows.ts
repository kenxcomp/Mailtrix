import { wrapTruncated } from '../../content/boundary.ts';
import type { Category, Severity } from '../../domain/contracts/enums.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { MessageRow } from '../../domain/contracts/schemas.ts';
import type { WrappedText } from '../../domain/text.ts';
import type { SecuritySignals } from '../../domain/types.ts';
import { IS_UNREAD } from '../../storage/visibility.ts';

export type SqlRow = Record<string, unknown>;

/** `m` is the message, `r` its triage result, if any. */
export const MESSAGE_COLUMNS = `m.id, m.thread_id, m.account_id, m.subject, m.from_name, m.from_address, m.received_at, m.security_json,
  ${IS_UNREAD} AS unread, coalesce(r.user_category, r.category) AS category, r.severity, r.summary`;
export const MESSAGE_TABLES = 'messages m LEFT JOIN triage_results r ON r.message_id = m.id';
export const NEWEST_FIRST = 'm.received_at DESC, m.id DESC';

/** Escaped characters allowed per field. */
export interface FieldLimits { subject: number; name: number; address: number; summary: number }
export const FIELD_LIMITS: Readonly<FieldLimits> = { subject: LIMITS.outSubject, name: LIMITS.outName, address: LIMITS.outAddress, summary: LIMITS.outSummary };

export function wrapNullable(value: unknown, maxChars: number): WrappedText | null {
  return typeof value === 'string' ? wrapTruncated(value, maxChars).text : null;
}

export function toMessageRow(row: SqlRow, limits: FieldLimits = FIELD_LIMITS): MessageRow {
  return {
    id: String(row['id']), thread_id: String(row['thread_id']), account_id: String(row['account_id']),
    subject: wrapTruncated(String(row['subject']), limits.subject).text,
    from: { name: wrapNullable(row['from_name'], limits.name), address: wrapNullable(row['from_address'], limits.address) },
    received_at: Number(row['received_at']), unread: row['unread'] === 1,
    category: (row['category'] ?? null) as Category | null, severity: (row['severity'] ?? null) as Severity | null,
    summary: wrapNullable(row['summary'], limits.summary), security: toSecurity(row['security_json']),
  };
}

export function toSecurity(json: unknown): MessageRow['security'] {
  const { level, codes } = JSON.parse(String(json)) as SecuritySignals;
  return { level, codes };
}
