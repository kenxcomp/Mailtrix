import { randomUUID } from 'node:crypto';
import { execute, type Execution } from '../actions/executor.ts';
import { requestedWork } from '../actions/work.ts';
import { intactContent, type RequestContent } from '../approval/content.ts';
import { areFilesIntact, mayUseFiles } from '../approval/files.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { dedupKey, NEEDED_POLICY, policyCovers, type ApprovalRefusal } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig, WriteSettings } from '../domain/types.ts';
import { getAccount } from '../storage/accounts.ts';
import { approveRequest, getRequest, type RequestWithStatus, type StoredRequest } from '../storage/approvals.ts';
import { writeAudit } from '../storage/audit.ts';
import { covers, withdrawConfirmation } from '../storage/chat-confirmations.ts';
import { kenotexCovers, readKenotexSettings } from '../storage/kenotex-settings.ts';
import { endExpiredClaims, isTaken, startApproved, type Operation } from '../storage/operations.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { backoffDelay } from '../sync/backoff.ts';
import { createExecutorPorts, type Approver, type ApprovingContext } from './action-ports.ts';
import { toPreview } from './approval-view.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { ApprovalPreview, OperationResult } from './write-services.ts';

const REFUSALS: Record<ApprovalRefusal, string> = {
  not_pending: 'this request was decided already', expired: 'this request has expired', altered: 'this request was changed after it was made',
  policy: 'the write policy of the account no longer allows this', settings: 'Kenotex was disabled or enabled anew since this request was made',
  wrong_code: 'that is not the code; nothing was approved',
  attachment: 'a file of this request is missing or was changed',
  confirmation: 'the confirmation in the chat does not cover this request any more',
};
export const invalidApproval = (refusal: ApprovalRefusal) => new MailtrixError('approval_invalid', REFUSALS[refusal], { refusal });

interface Decided { op: Operation & { claim: string }; account: AccountConfig; settings: WriteSettings }
interface Checked { found: RequestWithStatus; content: RequestContent }
/** `extra` is the check of the one who approves, in every transaction of `approve` and `approveConfirmed`. Null: nothing speaks against it. */
interface Run { context: ApprovingContext; by: Approver; extra: () => ApprovalRefusal | null; stop?: AbortSignal }

/** The way of the terminal to a decision `approved` (plan 3, section 6.4): one id, the complete preview, a typed code. */
export async function approve(context: ServiceContext, id: string, confirm: (preview: ApprovalPreview) => Promise<string>): Promise<OperationResult> {
  const { db } = context;
  const run: Run = { context, by: { actor: 'cli' }, extra: () => null };
  const { found, content, preview } = await load(run, id, (seen) => ({ preview: toPreview(db, seen.found, seen.content) }));
  if (!areFilesIntact(context.home, filesOf(content))) return refuse(run, found.request, 'attachment');
  const typed = (await confirm(preview)).trim().toLowerCase();
  await context.checkpoint('approval.previewed');
  if (typed !== found.request.payload_sha256.slice(0, LIMITS.approvalCodeChars)) return refuse(run, found.request, 'wrong_code');
  return carryOut(run, found.request, content, () => context.checkpoint('approval.decided'));
}

/**
 * The only other way (plan 4B, section 6.8): the code was typed in a chat, after its complete preview, and the confirmation is
 * `accepted`. The deciding transaction looks once more whether it names this request and whether the bot still listens to that
 * user there. `stop` ends the work, as for every operation of the daemon.
 */
export async function approveConfirmed(context: ApprovingContext, requestId: string, confirmationId: string, { stop, assertAlive }: { stop: AbortSignal; assertAlive: () => void }): Promise<OperationResult> {
  const run: Run = { context, by: { actor: 'chat', assertAlive }, stop, extra: () => (covers(context.db, confirmationId, requestId) ? null : 'confirmation') };
  const { found, content } = await load(run, requestId, () => ({}));
  if (!areFilesIntact(context.home, filesOf(content))) return refuse(run, found.request, 'attachment');
  return carryOut(run, found.request, content, async () => {});
}

const load = <T extends object>(run: Run, id: string, more: (seen: Checked) => T): Promise<Checked & T> => checked<Checked & T>(run, () => {
  const { db, now } = run.context;
  const found = required(getRequest(db, id, now()), 'request');
  const content = check(run, found);
  return typeof content === 'string' ? { refused: content, request: found.request } : { found, content, ...more({ found, content }) };
});

/** The process that stores the decision also runs the operation, once. */
async function carryOut(run: Run, request: StoredRequest, content: RequestContent, decided: () => Promise<void>): Promise<OperationResult> {
  const { op, account, settings } = await checked<Decided>(run, () => decide(run, request, content));
  await decided();
  const kenotexRevision = 'revision' in content.content ? content.content.revision : null;
  const ports = createExecutorPorts(run.context, run.by, hasFiles(content) ? LIMITS.attachmentSendTimeoutMs : LIMITS.operationTimeoutMs);
  return toResult(await execute(ports, { op, generation: account.generation, kenotexRevision, payloadSha256: request.payload_sha256 }, requestedWork(content), account, settings, run.stop));
}

const filesOf = ({ content }: RequestContent): readonly AttachedFile[] => ('text' in content ? content.attachments ?? [] : []);
const hasFiles = (content: RequestContent): boolean => filesOf(content).length > 0;

/** In the transaction of the decision: every check once more, against the row as it is now. */
function decide(run: Run, seen: StoredRequest, content: RequestContent): Decided | Refused {
  const { db, now } = run.context;
  const { actor } = run.by;
  const at = now();
  const account = required(getAccount(db, seen.account_id), 'account');
  const current = getRequest(db, seen.id, at);
  if (!current) return { refused: 'altered', request: seen };
  const intact = check(run, current);
  if (typeof intact === 'string') return { refused: intact, request: seen };
  if (current.request.payload_sha256 !== seen.payload_sha256) return { refused: 'altered', request: seen };
  const key = (seen.action === 'kenotex_todo' || seen.action === 'kenotex_event') && seen.target_key !== null ? dedupKey.kenotex(seen.action, seen.target_key) : null;
  // What a dead process has left must not wait for the daemon: it would still hold the key. Work of a rule is only tried again.
  endExpiredClaims(db, actor, seen.account_id, at, (op) => at + backoffDelay(op.attempts, Math.random()));
  if (key !== null && isTaken(db, seen.account_id, key, at)) throw new MailtrixError('conflict', 'this item was created already, or it is not known whether it was');
  const claim = randomUUID();
  // A chat may be waiting for its code to the same request.
  if (actor === 'cli') withdrawConfirmation(db, seen.id, actor, at);
  approveRequest(db, actor, seen, at);
  const op = startApproved(db, {
    accountId: seen.account_id, kind: seen.action, approvalId: seen.id, params: null, messageId: seen.target_message_id, dedupKey: key,
    draftId: 'draft_id' in content.content ? content.content.draft_id : null, claim, claimedUntil: at + (hasFiles(content) ? LIMITS.attachmentSendClaimMs : LIMITS.operationClaimMs),
  }, at);
  return { op: { ...op, claim }, account, settings: readWriteSettings(db, seen.account_id) };
}

/** The content if the request can be approved now, else why not. */
function check({ context: { db }, extra }: Run, { request, status }: RequestWithStatus): RequestContent | ApprovalRefusal {
  const content = intactContent(request);
  if (!content) return 'altered';
  if (status.state === 'expired') return 'expired';
  if (status.state !== 'pending') return 'not_pending';
  if (!policyCovers(readWriteSettings(db, request.account_id).policy, NEEDED_POLICY[request.action])) return 'policy';
  if ('revision' in content.content) {
    const settings = readKenotexSettings(db);
    if (settings.revision !== content.content.revision || !kenotexCovers(settings, request.account_id)) return 'settings';
  }
  if (!mayUseFiles(db, request.account_id, filesOf(content))) return 'attachment';
  return extra() ?? content;
}

interface Refused { refused: ApprovalRefusal; request: StoredRequest }

/** A refusal is an answer of the transaction, not an exception, so that its row in the log is stored. */
async function checked<T extends object>(run: Run, fn: () => T | Refused): Promise<T> {
  const result = await immediateWithRetry(run.context.db, () => {
    run.by.assertAlive?.();
    const answer = fn();
    if ('refused' in answer) auditRefusal(run, answer.request, answer.refused);
    return answer;
  });
  if ('refused' in result) throw invalidApproval(result.refused);
  return result;
}

async function refuse(run: Run, request: StoredRequest, refusal: ApprovalRefusal): Promise<never> {
  await immediateWithRetry(run.context.db, () => { run.by.assertAlive?.(); auditRefusal(run, request, refusal); });
  throw invalidApproval(refusal);
}

function auditRefusal({ context: { db, now }, by }: Run, { id, account_id, target_message_id, action }: StoredRequest, refusal: ApprovalRefusal): void {
  writeAudit(db, { at: now(), actor: by.actor, event: 'approval.refused', accountId: account_id, messageId: target_message_id, approvalId: id, outcome: refusal, detail: { kind: action } });
}

function toResult({ state, outcome, refusedRecipients, sentCopy }: Execution): OperationResult {
  if (state === 'pending' || state === 'running' || outcome === null) throw new MailtrixError('protocol_error', 'the operation has no end');
  return { state, outcome, refusedRecipients, sentCopy };
}
