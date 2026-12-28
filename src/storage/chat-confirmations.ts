import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ChatType, ConfirmationEndReason, ConfirmationKind, ConfirmationRefusal, ConfirmationResult, ConfirmationState } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { getRequest, rejectRequest, type RequestWithStatus } from './approvals.ts';
import { writeAudit, type AuditActor, type AuditDetail } from './audit.ts';

/** What waits for a code in a chat (plan 4B, section 6.8). Every function runs in a write transaction of the caller. */
export interface Confirmation {
  id: string; conversationId: number; botId: string; chatId: string; userId: string; chatType: ChatType;
  /** Null for the instructions, which belong to no account. */
  accountId: string | null;
  botRevision: number; kind: ConfirmationKind;
  /** The stored text. Whoever uses it checks the hash first. */
  contentJson: string;
  sha256: string; previewSha256: string; draftId: string | null; draftRevision: number | null;
  state: ConfirmationState; reason: ConfirmationEndReason | ConfirmationResult | null; attempts: number;
  createdAt: number; shownAt: number | null; expiresAt: number | null; decidedAt: number | null; inboxId: number | null;
}

const SELECT = 'SELECT c.*, v.bot_id, v.chat_id, v.user_id, v.chat_type FROM chat_confirmations c JOIN chat_conversations v ON v.id = c.conversation_id';
/** The bot runs with the settings under which `c` was made, and still listens to this user in this chat. */
const STANDS = `EXISTS (SELECT 1 FROM chat_bots b JOIN chat_allowed u ON u.bot_id = b.id AND u.kind = 'user' AND u.external_id = v.user_id
  JOIN chat_allowed t ON t.bot_id = b.id AND t.kind = 'chat' AND t.external_id = v.chat_id WHERE b.id = v.bot_id AND b.enabled = 1 AND b.discover = 0 AND b.revision = c.bot_revision)`;
const IS_OPEN = "c.state IN ('preparing','waiting')";

const toConfirmation = (row: Record<string, SQLOutputValue>): Confirmation => ({
  id: String(row['id']), conversationId: Number(row['conversation_id']), botId: String(row['bot_id']), chatId: String(row['chat_id']), userId: String(row['user_id']), chatType: row['chat_type'] as ChatType,
  accountId: row['account_id'] as string | null, botRevision: Number(row['bot_revision']), kind: row['kind'] as ConfirmationKind, contentJson: String(row['content_json']),
  sha256: String(row['sha256']), previewSha256: String(row['preview_sha256']), draftId: row['draft_id'] as string | null, draftRevision: row['draft_revision'] as number | null,
  state: row['state'] as ConfirmationState, reason: row['reason'] as Confirmation['reason'], attempts: Number(row['attempts']), createdAt: Number(row['created_at']),
  shownAt: row['shown_at'] as number | null, expiresAt: row['expires_at'] as number | null, decidedAt: row['decided_at'] as number | null, inboxId: row['inbox_id'] as number | null,
});
const all = (db: DatabaseSync, where: string, ...values: SQLOutputValue[]): Confirmation[] => db.prepare(`${SELECT} WHERE ${where}`).all(...values).map(toConfirmation);
const first = (db: DatabaseSync, where: string, ...values: SQLOutputValue[]): Confirmation | null => all(db, `${where} LIMIT 1`, ...values)[0] ?? null;

export const getConfirmation = (db: DatabaseSync, id: string): Confirmation | null => first(db, 'c.id = ?', id);
/** The one that is being shown or waits for its code. There is at most one. */
export const openConfirmation = (db: DatabaseSync, conversationId: number): Confirmation | null => first(db, `c.conversation_id = ? AND ${IS_OPEN}`, conversationId);
export const newestConfirmation = (db: DatabaseSync, conversationId: number): Confirmation | null => first(db, 'c.conversation_id = ? ORDER BY c.created_at DESC, c.decided_at DESC', conversationId);
export const openConfirmationsOf = (db: DatabaseSync, botId: string): Confirmation[] => all(db, `v.bot_id = ? AND ${IS_OPEN} ORDER BY c.created_at`, botId);
export const unfinishedConfirmations = (db: DatabaseSync): Confirmation[] => all(db, "c.state IN ('preparing','accepted') ORDER BY c.created_at");
/** `later`: a time that no confirmation can have, which means that the clock was set back. */
export const expiredConfirmations = (db: DatabaseSync, now: number): Confirmation[] => all(db, "c.state = 'waiting' AND (c.expires_at <= ?1 OR c.expires_at > ?1 + ?2) ORDER BY c.created_at", now, LIMITS.confirmationMs);
/** Open ones whose bot was changed since. */
export const revokedConfirmations = (db: DatabaseSync): Confirmation[] => all(db, `${IS_OPEN} AND NOT ${STANDS} ORDER BY c.created_at`);
/** Whether this text is the code of anything that the conversation was ever shown. */
export const isKnownCode = (db: DatabaseSync, conversationId: number, code: string): boolean => first(db, 'c.conversation_id = ? AND substr(c.sha256, 1, ?) = ?', conversationId, LIMITS.approvalCodeChars, code) !== null;

/** Whether the settings of the bot are still those under which the confirmation was made. */
export const stands = (db: DatabaseSync, id: string): boolean => first(db, `c.id = ? AND ${STANDS}`, id) !== null;
/** Whether a typed code covers this request at this moment. */
export const covers = (db: DatabaseSync, id: string, requestId: string): boolean =>
  first(db, `c.id = ? AND c.state = 'accepted' AND ${STANDS} AND EXISTS (SELECT 1 FROM chat_confirmation_requests q WHERE q.confirmation_id = c.id AND q.request_id = ?)`, id, requestId) !== null;

/** In the order in which they are carried out. */
export function requestsOf(db: DatabaseSync, id: string, now: number): RequestWithStatus[] {
  return db.prepare('SELECT request_id FROM chat_confirmation_requests WHERE confirmation_id = ? ORDER BY position').all(id).flatMap((row) => getRequest(db, String(row['request_id']), now) ?? []);
}

export type NewConfirmation = Pick<Confirmation, 'id' | 'conversationId' | 'accountId' | 'botRevision' | 'kind' | 'contentJson' | 'sha256' | 'previewSha256' | 'draftId' | 'draftRevision'> & { requestIds: readonly string[] };
export function insertConfirmation(db: DatabaseSync, made: NewConfirmation, now: number): Confirmation {
  db.prepare(`INSERT INTO chat_confirmations (id, conversation_id, account_id, bot_revision, kind, content_json, sha256, preview_sha256, draft_id, draft_revision, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?)`).run(made.id, made.conversationId, made.accountId, made.botRevision, made.kind, made.contentJson, made.sha256, made.previewSha256, made.draftId, made.draftRevision, now);
  for (const [position, requestId] of made.requestIds.entries()) db.prepare('INSERT INTO chat_confirmation_requests (confirmation_id, position, request_id) VALUES (?, ?, ?)').run(made.id, position, requestId);
  return getConfirmation(db, made.id)!;
}

/** Ids, kinds, counts and the hash only. The code is a part of the hash and is of no use after the confirmation. */
const detailOf = (c: Confirmation): AuditDetail => ({ bot: c.botId, conversation: c.conversationId, confirmation: c.id, kind: c.kind, revision: c.botRevision, sha256: c.sha256 });
type ConfirmationEvent = 'confirmation.shown' | 'confirmation.accepted' | 'confirmation.ended' | 'confirmation.finished';
const audit = (db: DatabaseSync, c: Confirmation, event: ConfirmationEvent, now: number, outcome: string | null, detail: AuditDetail = {}): number =>
  writeAudit(db, { at: now, actor: 'chat', event, accountId: c.accountId, outcome, detail: { ...detailOf(c), ...detail } });

/** Its last part has arrived. The time for the code begins. */
export function showConfirmation(db: DatabaseSync, c: Confirmation, parts: number, now: number): void {
  db.prepare("UPDATE chat_confirmations SET state = 'waiting', shown_at = ?, expires_at = ? WHERE id = ?").run(now, now + LIMITS.confirmationMs, c.id);
  audit(db, c, 'confirmation.shown', now, null, { parts });
}

/** The caller has checked everything in this transaction. */
export function acceptConfirmation(db: DatabaseSync, c: Confirmation, inboxId: number, now: number): void {
  db.prepare("UPDATE chat_confirmations SET state = 'accepted', decided_at = ?, inbox_id = ? WHERE id = ?").run(now, inboxId, c.id);
  audit(db, c, 'confirmation.accepted', now, null);
}

/** A code that confirmed nothing. `counted`: it was one of the few attempts. Returns how many are left. */
export function refuseCode(db: DatabaseSync, about: { botId: string; conversationId: number; confirmation: Confirmation | null }, refusal: ConfirmationRefusal, now: number): number {
  const { botId, conversationId, confirmation } = about;
  const attempts = (confirmation?.attempts ?? 0) + (refusal === 'wrong_code' ? 1 : 0);
  if (confirmation && refusal === 'wrong_code') db.prepare('UPDATE chat_confirmations SET attempts = ? WHERE id = ?').run(attempts, confirmation.id);
  writeAudit(db, { at: now, actor: 'chat', event: 'confirmation.refused', accountId: confirmation?.accountId ?? null, outcome: refusal, detail: confirmation ? { ...detailOf(confirmation), attempts } : { bot: botId, conversation: conversationId } });
  return LIMITS.confirmationAttempts - attempts;
}

/**
 * Ends one without a change, and rejects what was only filed for it. With `terminal` its requests stay open there. `decided`
 * is the one that is being decided at the terminal, whose `actor` then rejects the others.
 */
export function endConfirmation(db: DatabaseSync, c: Confirmation, reason: ConfirmationEndReason, now: number, { actor = 'chat', decided }: { actor?: AuditActor; decided?: string } = {}): void {
  db.prepare("UPDATE chat_confirmations SET state = 'ended', reason = ?, decided_at = coalesce(decided_at, ?) WHERE id = ?").run(reason, now, c.id);
  audit(db, c, 'confirmation.ended', now, reason);
  if (reason !== 'terminal') rejectUndecided(db, c, reason, now, actor, decided);
}

/** Every request that nobody has decided. `reason` is why the user's word does not cover it; null if the user said no. */
export function rejectUndecided(db: DatabaseSync, c: Confirmation, reason: ConfirmationEndReason, now: number, actor: AuditActor = 'chat', decided?: string): void {
  for (const { request, status } of requestsOf(db, c.id, now)) if (status.state === 'pending' && request.id !== decided) rejectRequest(db, actor, request, now, reason === 'rejected' ? null : reason);
}

/** The confirmed work is over. `detail` says what was made, by its number. */
export function finishConfirmation(db: DatabaseSync, c: Confirmation, result: ConfirmationResult, now: number, detail: AuditDetail = {}): void {
  db.prepare("UPDATE chat_confirmations SET state = 'finished', reason = ? WHERE id = ?").run(result, c.id);
  audit(db, c, 'confirmation.finished', now, result, detail);
}

/** Before the terminal decides about a request that a chat is being asked about: the code there is worth nothing from now on. */
export function withdrawConfirmation(db: DatabaseSync, requestId: string, actor: AuditActor, now: number): void {
  const open = first(db, `${IS_OPEN} AND EXISTS (SELECT 1 FROM chat_confirmation_requests q WHERE q.confirmation_id = c.id AND q.request_id = ?)`, requestId);
  if (open) endConfirmation(db, open, 'withdrawn', now, { actor, decided: requestId });
}
