import type { DatabaseSync } from 'node:sqlite';
import { intactContent } from '../approval/content.ts';
import { payloadHash } from '../approval/hash.ts';
import { NEEDED_POLICY, policyCovers, type ApprovalRefusal } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import type { AuditActor, AuditDetail } from '../storage/audit.ts';
import { getRequest } from '../storage/approvals.ts';
import { kenotexCovers, readKenotexSettings } from '../storage/kenotex-settings.ts';
import { audit, getOperation, RULE_STANDS, type Operation } from '../storage/operations.ts';
import { readWriteSettings } from '../storage/write-settings.ts';

/** The state of the world under which an operation was claimed. */
export interface Claimed {
  op: Operation & { claim: string };
  /** Of the account at the claim. */
  generation: string;
  /** Of the settings of Kenotex, for an item there. */
  kenotexRevision: string | null;
  /** Of the approved request. */
  payloadSha256: string | null;
}

/** The operation may not run any more. `ended`: somebody else has ended the row already, or it went with its account. */
export class DispatchRefused extends MailtrixError {
  readonly ended: boolean;
  constructor(code: 'write_not_allowed' | 'conflict' | 'timeout' | 'approval_invalid', message: string, { refusal, ended = false }: { refusal?: ApprovalRefusal; ended?: boolean } = {}) {
    super(code, message, refusal ? { refusal } : {});
    this.ended = ended;
  }
}

/**
 * The last step before the first command that can change something (plan 3, section 6.5). Runs in one write transaction,
 * so no other process can change what it has checked before `dispatched_at` is stored. Returns whether this was the first time.
 */
export function dispatchNow(db: DatabaseSync, actor: AuditActor, claimed: Claimed, now: number, detail: AuditDetail): boolean {
  const { op } = claimed;
  if (assertMayRun(db, claimed, now).dispatchedAt !== null) return false;
  db.prepare('UPDATE operations SET dispatched_at = ? WHERE id = ?').run(now, op.id);
  audit(db, actor, 'operation.started', op, now, null, detail);
  return true;
}

/** The same checks before a request that only prepares the change (plan 4A, section 6.9). The operation stays marked as one that has sent nothing. */
export function prepareNow(db: DatabaseSync, actor: AuditActor, claimed: Claimed, now: number, isFirst: boolean, detail: AuditDetail): void {
  assertMayRun(db, claimed, now);
  if (isFirst) audit(db, actor, 'operation.prepared', claimed.op, now, null, detail);
}

/**
 * Before the writer deletes its own draft. The claim, the approval and the time may be gone, but not the right to change drafts of
 * this account. The generation does not count, because every change of the policy gives a new one, also a change to `drafts_only`.
 * An operation goes with its account, so as long as its row is there, the account is the same.
 */
export function assertMayRelease(db: DatabaseSync, { op }: Claimed): void {
  if (!getOperation(db, op.id)) throw new DispatchRefused('conflict', 'the account was removed meanwhile');
  if (!policyCovers(readWriteSettings(db, op.accountId).policy, NEEDED_POLICY.save_draft)) throw new DispatchRefused('write_not_allowed', 'the write policy of the account no longer allows this');
}

function assertMayRun(db: DatabaseSync, { op, generation, kenotexRevision, payloadSha256 }: Claimed, now: number): Operation {
  const row = getOperation(db, op.id);
  if (row?.state !== 'running' || row.claim !== op.claim) throw new DispatchRefused('conflict', 'the operation was ended meanwhile', { ended: true });
  if (row.claimedUntil! <= now) throw new DispatchRefused('timeout', 'the time for the operation has run out');
  if (!policyCovers(readWriteSettings(db, op.accountId).policy, NEEDED_POLICY[op.kind])) throw new DispatchRefused('write_not_allowed', 'the write policy of the account no longer allows this');
  if (getAccount(db, op.accountId)?.generation !== generation) throw new DispatchRefused('conflict', 'the account changed meanwhile');
  if (!db.prepare(`SELECT 1 FROM operations o WHERE o.id = ? AND ${RULE_STANDS}`).get(op.id)) throw new DispatchRefused('write_not_allowed', 'the rule no longer allows this');
  if (kenotexRevision !== null) {
    const settings = readKenotexSettings(db);
    if (settings.revision !== kenotexRevision || !kenotexCovers(settings, op.accountId)) {
      throw op.approvalId === null ? new DispatchRefused('write_not_allowed', 'the settings of Kenotex have changed') : invalid('settings');
    }
  }
  if (op.approvalId !== null) assertApproved(db, op.approvalId, payloadSha256, now);
  return row;
}

const invalid = (refusal: ApprovalRefusal) => new DispatchRefused('approval_invalid', 'the approval is not valid any more', { refusal });

function assertApproved(db: DatabaseSync, id: string, shown: string | null, now: number): void {
  const found = getRequest(db, id, now);
  const decision = db.prepare('SELECT decision, payload_sha256 FROM approval_decisions WHERE request_id = ?').get(id);
  if (decision?.['decision'] !== 'approved') throw invalid('not_pending');
  if (!found || !intactContent(found.request) || decision['payload_sha256'] !== shown || payloadHash(found.request) !== shown) throw invalid('altered');
  if (found.request.expires_at <= now) throw invalid('expired');
}
