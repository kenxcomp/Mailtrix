import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import {
  NEEDED_POLICY, OPERATION_KINDS, OPERATION_OUTCOMES, policyCovers, type OperationKind, type OperationOutcome, type OperationState, type WritePolicy,
} from '../domain/contracts/writes.ts';
import { writeAudit, type AuditActor, type AuditDetail } from './audit.ts';

type Row = Record<string, SQLOutputValue>;

/** The permission of a rule at the moment when it made something. */
export interface RuleRef { id: number; authorization: string }
export interface Operation {
  id: number; accountId: string; kind: OperationKind; approvalId: string | null; rule: RuleRef | null; draftId: string | null; messageId: number | null;
  params: unknown; dedupKey: string | null; state: OperationState; attempts: number; notBefore: number | null;
  claim: string | null; claimedUntil: number | null; dispatchedAt: number | null; outcome: OperationOutcome | null; createdAt: number; finishedAt: number | null;
}

export function toOperation(row: Row): Operation {
  return {
    id: Number(row['id']), accountId: String(row['account_id']), kind: row['kind'] as OperationKind, approvalId: row['approval_id'] as string | null,
    rule: row['rule_id'] === null ? null : { id: Number(row['rule_id']), authorization: String(row['rule_authorization']) },
    draftId: row['draft_id'] as string | null, messageId: row['message_id'] as number | null,
    params: row['params_json'] === null ? null : JSON.parse(String(row['params_json'])) as unknown, dedupKey: row['dedup_key'] as string | null,
    state: row['state'] as OperationState, attempts: Number(row['attempts']), notBefore: row['not_before'] as number | null,
    claim: row['claim'] as string | null, claimedUntil: row['claimed_until'] as number | null, dispatchedAt: row['dispatched_at'] as number | null,
    outcome: row['outcome'] as OperationOutcome | null, createdAt: Number(row['created_at']), finishedAt: row['finished_at'] as number | null,
  };
}

export function getOperation(db: DatabaseSync, id: number): Operation | null {
  const row = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
  return row ? toOperation(row) : null;
}

/** A certain failure of this attempt is the end: a person approved it for one attempt, or it has used all of them. */
const isLastAttempt = ({ approvalId, attempts }: Operation): boolean => approvalId !== null || attempts >= LIMITS.operationMaxAttempts;

/**
 * True while an operation with this key exists that has not failed: the same thing must not be done again. One whose claim
 * ran out in its last attempt before it was dispatched has failed, although no daemon may have said so yet. Whoever then
 * inserts an operation with the key calls `endExpiredClaims` first, because the schema looks at the stored state.
 */
export function isTaken(db: DatabaseSync, accountId: string, dedupKey: string, now: number): boolean {
  const row = db.prepare("SELECT * FROM operations WHERE account_id = ? AND dedup_key = ? AND state <> 'failed'").get(accountId, dedupKey);
  if (!row) return false;
  const op = toOperation(row);
  return !(op.state === 'running' && op.dispatchedAt === null && op.claimedUntil! <= now && isLastAttempt(op));
}

export interface NewOperation {
  accountId: string; kind: OperationKind; params: object | null;
  rule?: RuleRef | null; draftId?: string | null; messageId?: number | null; dedupKey?: string | null;
}
const INSERT = `INSERT INTO operations (account_id, kind, approval_id, rule_id, rule_authorization, draft_id, message_id, params_json, dedup_key, state, attempts, claim, claimed_until, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const values = (op: NewOperation) => [op.rule?.id ?? null, op.rule?.authorization ?? null, op.draftId ?? null, op.messageId ?? null, op.params && JSON.stringify(op.params), op.dedupKey ?? null] as const;

/** Work for the daemon or the next `sync --once`. */
export function queueOperation(db: DatabaseSync, actor: AuditActor, op: NewOperation, now: number): number {
  const id = Number(db.prepare(INSERT).run(op.accountId, op.kind, null, ...values(op), 'pending', 0, null, null, now).lastInsertRowid);
  audit(db, actor, 'operation.queued', getOperation(db, id)!, now, null);
  return id;
}

/** Begins under the claim of the process that wrote the decision, and never waits. */
export function startApproved(db: DatabaseSync, op: NewOperation & { approvalId: string; claim: string; claimedUntil: number }, now: number): Operation {
  const id = Number(db.prepare(INSERT).run(op.accountId, op.kind, op.approvalId, ...values(op), 'running', 1, op.claim, op.claimedUntil, now).lastInsertRowid);
  return getOperation(db, id)!;
}

type OperationEvent = 'operation.queued' | 'operation.prepared' | 'operation.started' | 'operation.finished' | 'operation.refused';

export function audit(db: DatabaseSync, actor: AuditActor, event: OperationEvent, op: Operation, now: number, outcome: string | null, detail: AuditDetail = {}): void {
  writeAudit(db, {
    at: now, actor, event, accountId: op.accountId, messageId: op.messageId, approvalId: op.approvalId, outcome,
    detail: { kind: op.kind, operation: op.id, ...(op.rule ? { rule: op.rule.id } : {}), ...(op.draftId === null ? {} : { draft: op.draftId }), ...detail },
  });
}

export const stateOf = (outcome: OperationOutcome): OperationState => OPERATION_OUTCOMES[outcome as keyof typeof OPERATION_OUTCOMES] ?? 'failed';

/** Whether the log has the end of this operation, also when the row went with its account. Ids are never used again. */
export function isEndLogged(db: DatabaseSync, id: number): boolean {
  return db.prepare("SELECT 1 FROM audit_log WHERE event = 'operation.finished' AND json_extract(detail_json, '$.operation') = ? LIMIT 1").get(id) !== undefined;
}

/** The end is final. The caller knows that the row is still open. */
export function endOperation(db: DatabaseSync, actor: AuditActor, op: Operation, outcome: OperationOutcome, now: number, detail: AuditDetail = {}): void {
  db.prepare('UPDATE operations SET state = ?, outcome = ?, finished_at = ? WHERE id = ?').run(stateOf(outcome), outcome, now, op.id);
  audit(db, actor, 'operation.finished', op, now, outcome, detail);
}

/** A certain failure. Work that no person approved is tried again a few times, unless `notBefore` is null. */
export function failOperation(db: DatabaseSync, actor: AuditActor, op: Operation, code: string, now: number, notBefore: number | null, detail: AuditDetail = {}): void {
  if (notBefore === null || isLastAttempt(op)) { endOperation(db, actor, op, `failed:${code}`, now, detail); return; }
  db.prepare("UPDATE operations SET state = 'pending', claim = NULL, claimed_until = NULL, dispatched_at = NULL, not_before = ? WHERE id = ?").run(notBefore, op.id);
  audit(db, actor, 'operation.queued', op, now, `failed:${code}`, { ...detail, attempt: op.attempts });
}

/** `o` is an operation or draft of a rule. */
export const RULE_STANDS = '(o.rule_id IS NULL OR EXISTS (SELECT 1 FROM rules r WHERE r.id = o.rule_id AND r.enabled = 1 AND r.authorization = o.rule_authorization))';

/**
 * Ends the work of every rule that no longer has the authorization its work holds: operations fail, drafts that are
 * being written are discarded, and finished ones are not saved by themselves. Called with every change of a rule, and by
 * whoever looks for work first, because a command of the previous version changes rules too. `running` also ends work that
 * is claimed but not dispatched; without it, its executor does.
 */
export function endWorkOfWithdrawnRules(db: DatabaseSync, actor: AuditActor, now: number, { running }: { running: boolean }): void {
  const states = running ? "o.state IN ('pending','running') AND o.dispatched_at IS NULL" : "o.state = 'pending'";
  for (const row of db.prepare(`SELECT o.* FROM operations o WHERE ${states} AND NOT ${RULE_STANDS} ORDER BY o.id`).all()) endOperation(db, actor, toOperation(row), 'failed:write_not_allowed', now);
  for (const row of db.prepare(`SELECT o.id, o.account_id, o.source_message_id, o.rule_id FROM drafts o WHERE o.state = 'generating' AND NOT ${RULE_STANDS}`).all()) {
    db.prepare("UPDATE drafts SET state = 'discarded', claim = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?").run(now, row['id']!);
    writeAudit(db, { at: now, actor, event: 'draft.discarded', accountId: String(row['account_id']), messageId: row['source_message_id'] as number | null, detail: { draft: String(row['id']), rule: Number(row['rule_id']) } });
  }
  db.prepare(`UPDATE drafts AS o SET save_queued = 1 WHERE o.state = 'ready' AND o.save_queued = 0 AND NOT ${RULE_STANDS}`).run();
}

/** For a lower policy: ends what it no longer covers and has not been dispatched. */
export function endOperationsAbove(db: DatabaseSync, accountId: string, policy: WritePolicy, now: number): void {
  const above = OPERATION_KINDS.filter((kind) => !policyCovers(policy, NEEDED_POLICY[kind]));
  const open = db.prepare("SELECT * FROM operations WHERE account_id = ? AND state IN ('pending','running') AND dispatched_at IS NULL AND kind IN (SELECT value FROM json_each(?)) ORDER BY id");
  for (const row of open.all(accountId, JSON.stringify(above))) endOperation(db, 'cli', toOperation(row), 'failed:write_not_allowed', now);
}

/** For new settings of Kenotex: ends every item that was not dispatched under the old ones. */
export function endKenotexOperations(db: DatabaseSync, now: number): void {
  const open = db.prepare("SELECT * FROM operations WHERE kind IN ('kenotex_todo','kenotex_event') AND state IN ('pending','running') AND dispatched_at IS NULL ORDER BY id");
  for (const row of open.all()) endOperation(db, 'cli', toOperation(row), 'failed:write_not_allowed', now);
}

/** Only once: the schema refuses to replace them. */
export function setParams(db: DatabaseSync, id: number, params: object): void { db.prepare('UPDATE operations SET params_json = ? WHERE id = ?').run(JSON.stringify(params), id); }

/** Items that rules have created for the account since `since`, or may have, or are about to. */
export function countRuleItems(db: DatabaseSync, accountId: string, since: number): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM operations WHERE account_id = ? AND kind IN ('kenotex_todo','kenotex_event') AND rule_id IS NOT NULL
    AND ((state IN ('pending','running') AND params_json IS NOT NULL) OR (state IN ('done','unknown') AND finished_at >= ?))`).get(accountId, since)!['n']);
}

/** Whether there is anything to claim or to end. Read before a transaction, because most accounts never have any. */
export function hasOpenOperations(db: DatabaseSync, accountId: string, now: number): boolean {
  return db.prepare("SELECT 1 FROM operations WHERE account_id = ? AND state IN ('pending','running') AND (state = 'pending' OR claimed_until <= ?) LIMIT 1").get(accountId, now) !== undefined;
}

/** When the next claim runs out, or null without one. Not later than any claim lasts, because the clock may have been set back since. */
export function nextClaimEnd(db: DatabaseSync, accountId: string, now: number): number | null {
  const row = db.prepare("SELECT min(claimed_until, ?) AS at FROM operations WHERE account_id = ? AND state = 'running' ORDER BY claimed_until LIMIT 1").get(now + LIMITS.operationClaimMs, accountId);
  return row ? Number(row['at']) : null;
}

/** Ends what nobody works on any more, also of an approved request. `retryAt`: when work that no person approved may be tried again. */
export function endExpiredClaims(db: DatabaseSync, actor: AuditActor, accountId: string, now: number, retryAt: (op: Operation) => number | null): void {
  for (const row of db.prepare("SELECT * FROM operations WHERE account_id = ? AND state = 'running' AND claimed_until <= ? ORDER BY id").all(accountId, now)) {
    const op = toOperation(row);
    if (op.dispatchedAt !== null) endOperation(db, actor, op, 'unknown', now);
    else failOperation(db, actor, op, 'timeout', now, retryAt(op));
  }
}

/**
 * What may be tried, in this order: getting dangerous mail out of the way comes first. An archive or a move is left out while a label
 * of the same message from before it is open, because the label would not find the mail any more.
 */
export function pendingOperations(db: DatabaseSync, accountId: string): Operation[] {
  return db.prepare(`SELECT * FROM operations o WHERE o.account_id = ?1 AND o.state = 'pending' AND NOT (o.kind IN ('archive','move') AND EXISTS (SELECT 1 FROM operations l
      WHERE l.account_id = ?1 AND l.state IN ('pending','running') AND l.kind = 'label' AND l.message_id = o.message_id AND l.id < o.id))
    ORDER BY o.kind = 'quarantine' DESC, o.id`).all(accountId).map(toOperation);
}

export function claimOperation(db: DatabaseSync, op: Operation, claim: string, claimedUntil: number): Operation & { claim: string } {
  db.prepare("UPDATE operations SET state = 'running', claim = ?, claimed_until = ?, not_before = NULL, attempts = attempts + 1 WHERE id = ?").run(claim, claimedUntil, op.id);
  return { ...getOperation(db, op.id)!, claim };
}

/** Quarantines by rule of messages with level `high` that failed since `since`. Whether the user is still to be asked about one is not known here. */
export function failedQuarantines(db: DatabaseSync, accountId: string, since: number): Operation[] {
  return db.prepare(`SELECT o.* FROM operations o JOIN messages m ON m.id = o.message_id
    WHERE o.account_id = ? AND o.kind = 'quarantine' AND o.state = 'failed' AND o.rule_id IS NOT NULL AND o.finished_at > ? AND json_extract(m.security_json, '$.level') = 'high'
    ORDER BY o.id`).all(accountId, since).map(toOperation);
}

/** Whether the daemon could not make a request of this kind for the message after the operation had ended. The order of the log decides, because the clock may have been set back. */
export function isRequestRefusedAfter(db: DatabaseSync, { id, kind, messageId }: Operation): boolean {
  return db.prepare(`SELECT 1 FROM audit_log r WHERE r.event = 'request.refused' AND r.actor = 'daemon' AND r.message_id = ? AND json_extract(r.detail_json, '$.kind') = ?
    AND EXISTS (SELECT 1 FROM audit_log e WHERE e.id < r.id AND e.event = 'operation.finished' AND json_extract(e.detail_json, '$.operation') = ?) LIMIT 1`).get(messageId, kind, id) !== undefined;
}

/** The user discarded the draft. A save that is on its way already cannot be recalled. */
export function endSavesOf(db: DatabaseSync, accountId: string, draftId: string, now: number): void {
  const open = db.prepare("SELECT * FROM operations WHERE account_id = ? AND draft_id = ? AND kind = 'save_draft' AND state IN ('pending','running') AND dispatched_at IS NULL ORDER BY id");
  for (const row of open.all(accountId, draftId)) endOperation(db, 'cli', toOperation(row), 'failed:conflict', now);
}

/** Operations that ended without a clear result since `since`, also those whose process has ended without a word. */
export function unclearOperations(db: DatabaseSync, since: number, now: number): Operation[] {
  return db.prepare("SELECT * FROM operations WHERE (state = 'unknown' AND finished_at >= ?) OR (state = 'running' AND dispatched_at IS NOT NULL AND claimed_until <= ?) ORDER BY id").all(since, now).map(toOperation);
}

/** Why the newest item for Kenotex that was tried has not been created, or null. */
export function lastItemProblem(db: DatabaseSync): string | null {
  const row = db.prepare(`SELECT o.id, o.state FROM operations o WHERE o.kind IN ('kenotex_todo','kenotex_event') AND o.attempts > 0 AND o.state IN ('pending','done','failed') ORDER BY coalesce(o.finished_at, o.created_at) DESC, o.id DESC LIMIT 1`).get();
  if (!row || row['state'] === 'done') return null;
  const last = db.prepare("SELECT outcome FROM audit_log WHERE json_extract(detail_json, '$.operation') = ? AND event IN ('operation.queued','operation.finished') AND outcome IS NOT NULL ORDER BY id DESC LIMIT 1").get(row['id']!);
  return last ? String(last['outcome']) : null;
}
