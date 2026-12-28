import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import type { AttachmentState, BodyFormat, DraftEngine, DraftFallbackReason, DraftKind, DraftOrigin, DraftState, DraftTarget, OperationState } from '../domain/contracts/writes.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { writeAudit, type AuditActor, type AuditDetail } from './audit.ts';
import { RULE_STANDS, type RuleRef } from './operations.ts';

type Row = Record<string, SQLOutputValue>;

export interface StoredDraft {
  id: string; accountId: string; kind: DraftKind; messageId: number | null; state: DraftState; revision: number; saveTo: DraftTarget;
  to: string[]; cc: string[]; subject: string;
  /** The own text, without the quote. */
  text: string;
  includeQuote: boolean; intent: string | null; engine: DraftEngine | null; fallbackReason: DraftFallbackReason | null;
  createdBy: DraftOrigin;
  /** The recipients that the user typed in a chat. Any other one there that is not of the original was named by a model. */
  typed: string[];
  /** Something in it can repeat the body or summary of a mail, because a model wrote it with one before it. Stays for good. */
  hasMail: boolean;
  rule: RuleRef | null; saveQueued: boolean; claim: string | null; starts: number; createdAt: number; updatedAt: number;
  /** Of the newest save at the provider. */
  saveState: OperationState | null;
  bodyFormat: BodyFormat;
  /** What was asked for, as places in `attachments.position`. */
  attachOriginal: 'none' | 'all' | number[]; attachmentsState: AttachmentState; attachmentsError: ErrorCode | null; attachmentsAttempts: number;
  /** The stored files, in the order in which they are sent. */
  attachments: AttachedFile[];
}

const COLUMNS = `d.*, (SELECT o.state FROM operations o WHERE o.account_id = d.account_id AND o.draft_id = d.id AND o.kind = 'save_draft' ORDER BY o.id DESC LIMIT 1) AS save_state,
  (SELECT json_group_array(json_object('sha256', f.sha256, 'filename', f.filename, 'mime_type', f.mime_type, 'size', f.size, 'origin', f.origin, 'source_position', a.source_position) ORDER BY a.position)
    FROM draft_attachments a JOIN attachment_files f ON f.id = a.file_id WHERE a.draft_id = d.id) AS attachments_json`;

function toDraft(row: Row): StoredDraft {
  return {
    id: String(row['id']), accountId: String(row['account_id']), kind: row['kind'] as DraftKind, messageId: row['source_message_id'] as number | null,
    state: row['state'] as DraftState, revision: Number(row['revision']), saveTo: row['save_to'] as DraftTarget,
    to: JSON.parse(String(row['to_json'])) as string[], cc: JSON.parse(String(row['cc_json'])) as string[], subject: String(row['subject']), text: String(row['body_text']),
    includeQuote: row['include_quote'] === 1, intent: row['intent'] as string | null, engine: row['engine'] as DraftEngine | null, fallbackReason: row['fallback_reason'] as DraftFallbackReason | null,
    createdBy: row['via_chat'] === 1 ? 'chat' : row['created_by'] as DraftOrigin, typed: row['typed_json'] === null ? [] : JSON.parse(String(row['typed_json'])) as string[], hasMail: row['has_mail'] === 1, rule: row['rule_id'] === null ? null : { id: Number(row['rule_id']), authorization: String(row['rule_authorization']) },
    saveQueued: row['save_queued'] === 1, claim: row['claim'] as string | null, starts: Number(row['starts']), createdAt: Number(row['created_at']), updatedAt: Number(row['updated_at']),
    saveState: row['save_state'] as OperationState | null, bodyFormat: row['body_format'] as BodyFormat, attachOriginal: toSelection(String(row['attach_original'])),
    attachmentsState: row['attachments_state'] as AttachmentState, attachmentsError: row['attachments_error'] as ErrorCode | null, attachmentsAttempts: Number(row['attachments_attempts']), attachments: JSON.parse(String(row['attachments_json'])) as AttachedFile[],
  };
}

export const fromSelection = (selection: StoredDraft['attachOriginal']): string => (typeof selection === 'string' ? selection : JSON.stringify(selection));
const toSelection = (stored: string): StoredDraft['attachOriginal'] => (stored === 'none' || stored === 'all' ? stored : JSON.parse(stored) as number[]);

export function getDraft(db: DatabaseSync, id: string): StoredDraft | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM drafts d WHERE d.id = ?`).get(id);
  return row ? toDraft(row) : null;
}

/** Newest first, without discarded ones. */
export function listDrafts(db: DatabaseSync, { accounts, before, limit }: { accounts?: readonly string[]; before?: { at: number; id: string }; limit?: number }): StoredDraft[] {
  return db.prepare(`SELECT ${COLUMNS} FROM drafts d WHERE d.state <> 'discarded' AND (?1 IS NULL OR d.account_id IN (SELECT value FROM json_each(?1)))
      AND (?2 IS NULL OR (d.created_at, d.id) < (?2, ?3)) ORDER BY d.created_at DESC, d.id DESC LIMIT ?4`)
    .all(accounts ? JSON.stringify(accounts) : null, before?.at ?? null, before?.id ?? null, limit ?? -1).map(toDraft);
}

/** Not discarded ones of this origin. `since` counts only newer ones, and those that were discarded too. */
export function countDrafts(db: DatabaseSync, accountId: string, origin: DraftOrigin, since?: number): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM drafts WHERE account_id = ?1 AND iif(via_chat = 1, 'chat', created_by) = ?2 AND ${since === undefined ? "state <> 'discarded' AND ?3 IS NULL" : 'created_at >= ?3'}`)
    .get(accountId, origin, since ?? null)!['n']);
}

export type NewDraftRow = Pick<StoredDraft, 'id' | 'accountId' | 'kind' | 'messageId' | 'saveTo' | 'to' | 'cc' | 'subject' | 'text' | 'includeQuote' | 'intent' | 'engine' | 'createdBy' | 'rule' | 'bodyFormat' | 'attachOriginal'> & {
  /** `wanted`: the daemon fetches the attachments of the original later. */
  attachmentsState: 'none' | 'wanted';
  state: 'generating' | 'ready'; fallbackReason?: DraftFallbackReason | null; typed?: readonly string[]; hasMail?: boolean };
const ACTORS = { cli: 'cli', mcp: 'mcp', rule: 'daemon', chat: 'chat' } as const satisfies Record<DraftOrigin, AuditActor>;

export function insertDraft(db: DatabaseSync, draft: NewDraftRow, now: number): void {
  const isChat = draft.createdBy === 'chat';
  db.prepare(`INSERT INTO drafts (id, account_id, kind, source_message_id, state, revision, save_to, to_json, cc_json, subject, body_text, include_quote, intent, engine, fallback_reason, created_by, rule_id, rule_authorization,
      body_format, attach_original, attachments_state, via_chat, typed_json, has_mail, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    draft.id, draft.accountId, draft.kind, draft.messageId, draft.state, draft.saveTo, JSON.stringify(draft.to), JSON.stringify(draft.cc), draft.subject, draft.text, draft.includeQuote ? 1 : 0,
    draft.intent, draft.engine, draft.fallbackReason ?? null, isChat ? 'cli' : draft.createdBy, draft.rule?.id ?? null, draft.rule?.authorization ?? null, draft.bodyFormat, fromSelection(draft.attachOriginal), draft.attachmentsState, isChat ? 1 : 0, isChat ? JSON.stringify(draft.typed ?? []) : null, draft.hasMail ? 1 : 0, now, now);
  writeAudit(db, {
    at: now, actor: ACTORS[draft.createdBy], event: 'draft.created', accountId: draft.accountId, messageId: draft.messageId,
    detail: { kind: draft.kind, draft: draft.id, recipients: draft.to.length + draft.cc.length, save_to: draft.saveTo, ...(draft.rule ? { rule: draft.rule.id } : {}) },
  });
}

type Change = Partial<Pick<StoredDraft, 'state' | 'text' | 'engine' | 'fallbackReason' | 'revision' | 'subject' | 'to' | 'cc' | 'typed' | 'bodyFormat' | 'hasMail'>>;

/** Every change ends a claim: what was being written for the draft can no longer be stored. */
function change(db: DatabaseSync, actor: AuditActor, event: 'draft.changed' | 'draft.discarded', draft: StoredDraft, changes: Change, now: number, detail: AuditDetail = {}): void {
  const next = { ...draft, ...changes };
  db.prepare(`UPDATE drafts SET state = ?, body_text = ?, engine = ?, fallback_reason = ?, revision = ?, subject = ?, to_json = ?, cc_json = ?, typed_json = ?, body_format = ?, has_mail = max(has_mail, ?),
    claim = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?`)
    .run(next.state, next.text, next.engine, next.fallbackReason, next.revision, next.subject, JSON.stringify(next.to), JSON.stringify(next.cc), draft.createdBy === 'chat' ? JSON.stringify(next.typed) : null, next.bodyFormat, next.hasMail ? 1 : 0, now, draft.id);
  writeAudit(db, { at: now, actor, event, accountId: draft.accountId, messageId: draft.messageId, detail: { draft: draft.id, revision: next.revision, ...(draft.rule ? { rule: draft.rule.id } : {}), ...detail } });
}

/** What takes the place of the earlier content. A text names who wrote it: the user, or a model on the user's wish. */
export type DraftEdit = Partial<Pick<StoredDraft, 'subject' | 'to' | 'cc' | 'typed' | 'bodyFormat' | 'hasMail'>> & { written?: { text: string; engine: 'given' | 'llm' } };
/** Raises the revision, so that no request or save of the earlier content is taken for one of this. The caller has checked the result. */
export function editDraft(db: DatabaseSync, actor: AuditActor, draft: StoredDraft, { written, ...rest }: DraftEdit, now: number): void {
  change(db, actor, 'draft.changed', draft, { ...rest, ...(written ? { ...written, fallbackReason: null } : {}), revision: draft.revision + 1 }, now, { engine: written?.engine ?? draft.engine });
}
export function discardDraft(db: DatabaseSync, actor: AuditActor, draft: StoredDraft, now: number): void { change(db, actor, 'draft.discarded', draft, { state: 'discarded' }, now); }

export interface WrittenText { text: string; engine: 'llm' | 'template'; fallbackReason: DraftFallbackReason | null; hasMail: boolean }
/** The daemon has written the notes out. */
export function finishDraft(db: DatabaseSync, draft: StoredDraft, written: WrittenText, now: number): void {
  change(db, 'daemon', 'draft.changed', draft, { state: 'ready', ...written }, now, { engine: written.engine, ...(written.fallbackReason === null ? {} : { fallback: written.fallbackReason }) });
}

/** The next one whose notes the daemon has to write out. */
export function nextUnwritten(db: DatabaseSync, accountId: string, now: number): StoredDraft | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM drafts d WHERE d.account_id = ? AND d.state = 'generating' AND (d.claim IS NULL OR d.claimed_until <= ?) ORDER BY d.created_at, d.id LIMIT 1`).get(accountId, now);
  return row ? toDraft(row) : null;
}
/** When the next claim of a draft runs out, or null without one. Not later than any claim lasts, because the clock may have been set back since. */
export function nextDraftClaimEnd(db: DatabaseSync, accountId: string, now: number): number | null {
  const row = db.prepare("SELECT min(claimed_until, ?) AS at FROM drafts WHERE account_id = ? AND state = 'generating' AND claim IS NOT NULL ORDER BY claimed_until LIMIT 1").get(now + LIMITS.operationClaimMs, accountId);
  return row ? Number(row['at']) : null;
}
export function claimDraft(db: DatabaseSync, id: string, claim: string, claimedUntil: number): void {
  db.prepare('UPDATE drafts SET claim = ?, claimed_until = ?, starts = starts + 1 WHERE id = ?').run(claim, claimedUntil, id);
}
/** `uncounted`: it was stopped on purpose. */
export function releaseDraft(db: DatabaseSync, id: string, claim: string, uncounted: boolean): void {
  db.prepare("UPDATE drafts SET claim = NULL, claimed_until = NULL, starts = max(0, starts - ?) WHERE id = ? AND claim = ?").run(uncounted ? 1 : 0, id, claim);
}
/** Interrupted drafts start again. Only the process with the daemon lock claims any, so call it before it does. */
export function recoverDrafts(db: DatabaseSync, accountId: string | null = null): void {
  db.prepare("UPDATE drafts SET claim = NULL, claimed_until = NULL WHERE claim IS NOT NULL AND (?1 IS NULL OR account_id = ?1)").run(accountId);
}

/** Finished drafts for the provider that nobody has saved yet, unless the user withdrew the rule that made them. */
export function unsavedDrafts(db: DatabaseSync, accountId: string): StoredDraft[] {
  return db.prepare(`SELECT ${COLUMNS} FROM drafts d WHERE d.account_id = ? AND d.state = 'ready' AND d.save_to = 'provider' AND d.save_queued = 0 AND d.attachments_state IN ('none','ready')
    AND EXISTS (SELECT 1 FROM drafts o WHERE o.id = d.id AND ${RULE_STANDS}) ORDER BY d.created_at, d.id`).all(accountId).map(toDraft);
}
export function markSaveQueued(db: DatabaseSync, id: string): void { db.prepare('UPDATE drafts SET save_queued = 1 WHERE id = ?').run(id); }

/** Old drafts go, with those that were discarded. A save that waits holds its own copy but needs its draft. */
export function deleteOldDrafts(db: DatabaseSync, now: number): void {
  db.prepare("DELETE FROM drafts WHERE updated_at < ? AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.draft_id = drafts.id AND o.state IN ('pending','running'))").run(now - LIMITS.draftKeepMs);
}
