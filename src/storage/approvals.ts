import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ApprovalColumns } from '../domain/contracts/canonical.ts';
import { APPROVAL_ACTIONS, NEEDED_POLICY, policyCovers, type ApprovalAction, type ApprovalState, type OperationOutcome, type RequestActor, type WritePolicy } from '../domain/contracts/writes.ts';
import type { ConfirmationEndReason } from '../domain/contracts/chat-names.ts';
import { payloadHash } from '../approval/hash.ts';
import { writeAudit, type AuditActor } from './audit.ts';

type Row = Record<string, SQLOutputValue>;

/** The stored columns as they are. Whoever uses their content checks the hash first. */
export interface StoredRequest extends ApprovalColumns { action: ApprovalAction; actor: RequestActor; payload_sha256: string }
/** `outcome` is that of the operation. */
export interface RequestStatus { state: ApprovalState; outcome: OperationOutcome | null; decidedAt: number | null }

const COLUMNS = 'q.id, q.account_id, q.action, q.actor, q.target_message_id, q.target_key, q.recipients_json, q.subject, q.content_json, q.created_at, q.expires_at, q.payload_sha256';
const STATUS = 'd.decision, d.decided_at, o.state AS op_state, o.outcome AS op_outcome, o.claimed_until AS op_until, o.dispatched_at AS op_dispatched';
const TABLES = 'approval_requests q LEFT JOIN approval_decisions d ON d.request_id = q.id LEFT JOIN operations o ON o.approval_id = q.id';
/** Undecided and not expired at the time ?. */
const IS_OPEN = '(d.request_id IS NULL AND q.expires_at > ?)';

function toRequest(row: Row): StoredRequest {
  return {
    id: String(row['id']), account_id: String(row['account_id']), action: row['action'] as ApprovalAction, actor: row['actor'] as RequestActor,
    target_message_id: row['target_message_id'] as number | null, target_key: row['target_key'] as string | null, recipients_json: String(row['recipients_json']),
    subject: row['subject'] as string | null, content_json: String(row['content_json']), created_at: Number(row['created_at']), expires_at: Number(row['expires_at']),
    payload_sha256: String(row['payload_sha256']),
  };
}

/** An operation whose claim has run out is shown the way it will end, because nobody works on it any more. */
function toStatus(row: Row, now: number): RequestStatus {
  const decidedAt = row['decided_at'] as number | null;
  if (row['decision'] === null) return { state: Number(row['expires_at']) > now ? 'pending' : 'expired', outcome: null, decidedAt };
  if (row['decision'] === 'rejected') return { state: 'rejected', outcome: null, decidedAt };
  const state = row['op_state'] as ApprovalState;
  if (state === 'running' && Number(row['op_until']) <= now) {
    return row['op_dispatched'] === null ? { state: 'failed', outcome: 'failed:timeout', decidedAt } : { state: 'unknown', outcome: 'unknown', decidedAt };
  }
  return { state, outcome: row['op_outcome'] as OperationOutcome | null, decidedAt };
}

export interface RequestWithStatus { request: StoredRequest; status: RequestStatus }

export function getRequest(db: DatabaseSync, id: string, now: number): RequestWithStatus | null {
  const row = db.prepare(`SELECT ${COLUMNS}, ${STATUS} FROM ${TABLES} WHERE q.id = ?`).get(id);
  return row ? { request: toRequest(row), status: toStatus(row, now) } : null;
}

export interface RequestPage { accounts?: readonly string[]; all: boolean; before?: { at: number; id: string }; limit?: number }

/** Newest first. Without `all` only requests that wait for a decision or are being carried out. */
export function listRequests(db: DatabaseSync, { accounts, all, before, limit }: RequestPage, now: number): RequestWithStatus[] {
  return db.prepare(`SELECT ${COLUMNS}, ${STATUS} FROM ${TABLES}
    WHERE (?1 IS NULL OR q.account_id IN (SELECT value FROM json_each(?1))) AND (?2 IS NULL OR (q.created_at, q.id) < (?2, ?3))
      AND (?4 = 1 OR (d.request_id IS NULL AND q.expires_at > ?5) OR (o.state = 'running' AND o.claimed_until > ?5))
    ORDER BY q.created_at DESC, q.id DESC LIMIT ?6`).all(accounts ? JSON.stringify(accounts) : null, before?.at ?? null, before?.id ?? null, all ? 1 : 0, now, limit ?? -1)
    .map((row) => ({ request: toRequest(row), status: toStatus(row, now) }));
}

export function countOpen(db: DatabaseSync, accountId: string, actor: RequestActor, now: number): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM approval_requests q LEFT JOIN approval_decisions d ON d.request_id = q.id
    WHERE q.account_id = ? AND q.actor = ? AND ${IS_OPEN}`).get(accountId, actor, now)!['n']);
}

export function hasOpenRequest(db: DatabaseSync, accountId: string, now: number): boolean {
  return db.prepare(`SELECT 1 FROM approval_requests q LEFT JOIN approval_decisions d ON d.request_id = q.id WHERE q.account_id = ? AND ${IS_OPEN} LIMIT 1`).get(accountId, now) !== undefined;
}

/** The open requests of the account for this action and message, oldest first. */
export function openRequests(db: DatabaseSync, accountId: string, action: ApprovalAction, messageId: number | null, now: number): StoredRequest[] {
  return db.prepare(`SELECT ${COLUMNS} FROM approval_requests q LEFT JOIN approval_decisions d ON d.request_id = q.id
    WHERE q.account_id = ? AND q.action = ? AND q.target_message_id IS ? AND ${IS_OPEN} ORDER BY q.created_at, q.id`).all(accountId, action, messageId, now).map(toRequest);
}

/** Every request of the account for this action and message, whatever became of it. */
export function requestsAbout(db: DatabaseSync, accountId: string, action: ApprovalAction, messageId: number, now: number): RequestWithStatus[] {
  return db.prepare(`SELECT ${COLUMNS}, ${STATUS} FROM ${TABLES} WHERE q.account_id = ? AND q.action = ? AND q.target_message_id = ?`).all(accountId, action, messageId)
    .map((row) => ({ request: toRequest(row), status: toStatus(row, now) }));
}

/** Stores the finished request. Nothing in it is looked up again later. */
export function insertRequest(db: DatabaseSync, columns: Omit<StoredRequest, 'payload_sha256'>, detail: { recipients?: number; draft?: string } = {}): StoredRequest {
  const row = { ...columns, payload_sha256: payloadHash(columns) };
  db.prepare(`INSERT INTO approval_requests (id, account_id, action, actor, target_message_id, target_key, recipients_json, subject, content_json, created_at, expires_at, payload_sha256)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.account_id, row.action, row.actor, row.target_message_id, row.target_key, row.recipients_json, row.subject, row.content_json, row.created_at, row.expires_at, row.payload_sha256);
  writeAudit(db, {
    at: row.created_at, actor: row.actor, event: 'approval.requested', accountId: row.account_id, messageId: row.target_message_id, approvalId: row.id,
    detail: { kind: row.action, payload_sha256: row.payload_sha256, ...detail },
  });
  return row;
}

/** The answer of the user to exactly this content. The caller has checked everything in this transaction. */
export function approveRequest(db: DatabaseSync, actor: AuditActor, request: StoredRequest, now: number): void {
  db.prepare("INSERT INTO approval_decisions (request_id, decision, payload_sha256, decided_at) VALUES (?, 'approved', ?, ?)").run(request.id, request.payload_sha256, now);
  writeAudit(db, {
    at: now, actor, event: 'approval.approved', accountId: request.account_id, messageId: request.target_message_id, approvalId: request.id,
    detail: { kind: request.action, payload_sha256: request.payload_sha256 },
  });
}

/** `outcome`: why, when it was not the user's own word. */
export function rejectRequest(db: DatabaseSync, actor: AuditActor, request: StoredRequest, now: number, outcome: 'policy' | ConfirmationEndReason | null = null): void {
  db.prepare("INSERT INTO approval_decisions (request_id, decision, payload_sha256, decided_at) VALUES (?, 'rejected', ?, ?)").run(request.id, request.payload_sha256, now);
  writeAudit(db, {
    at: now, actor, event: 'approval.rejected', accountId: request.account_id, messageId: request.target_message_id, approvalId: request.id, outcome,
    detail: { kind: request.action, payload_sha256: request.payload_sha256 },
  });
}

/** For a lower policy: nobody can approve these any more, also after the policy is raised again. */
export function rejectRequestsAbove(db: DatabaseSync, accountId: string, policy: WritePolicy, now: number): void {
  const above = APPROVAL_ACTIONS.filter((action) => !policyCovers(policy, NEEDED_POLICY[action]));
  const found = db.prepare(`SELECT ${COLUMNS} FROM approval_requests q LEFT JOIN approval_decisions d ON d.request_id = q.id
    WHERE q.account_id = ? AND q.action IN (SELECT value FROM json_each(?)) AND ${IS_OPEN} ORDER BY q.created_at, q.id`).all(accountId, JSON.stringify(above), now);
  for (const row of found) rejectRequest(db, 'cli', toRequest(row), now, 'policy');
}
