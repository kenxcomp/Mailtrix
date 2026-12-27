import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { OperationOutcome, OperationState } from '../domain/contracts/writes.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import type { ActionResult, Dispatch, MailWriter, MailWriterFactory, MessageDispatch, SendResult } from '../domain/ports.ts';
import type { AccountConfig, WriteSettings } from '../domain/types.ts';
import { buildMime } from '../mime/build.ts';
import type { AuditActor, AuditDetail } from '../storage/audit.ts';
import { audit, endOperation, failOperation, getOperation, isEndLogged, stateOf } from '../storage/operations.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { DispatchRefused, dispatchNow, type Claimed } from './dispatch.ts';
import { PartialChange, type KenotexItems } from './ports.ts';
import type { MessageWork, Work } from './work.ts';

/** After the time limit, how long a writer may take to say what it knows. */
const LAST_WORD_MS = 2_000;

export interface ExecutorDeps {
  db: DatabaseSync; actor: AuditActor; now: () => number; writers: MailWriterFactory; kenotex: KenotexItems;
  /** Throws when this process may not write any more. */
  assertAlive?: () => void;
  checkpoint: (name: 'operation.before_dispatch' | 'operation.dispatched' | 'operation.answered') => Promise<void>;
  timeoutMs: number;
  /** For work that no person approved: when to try again after this error, or null for never. */
  retryAt?: (error: MailtrixError, attempts: number) => number | null;
}
export interface Execution {
  state: OperationState; outcome: OperationOutcome | null;
  refusedRecipients: string[]; sentCopy: SendResult['sentCopy'] | null;
}

type End =
  | { outcome: OperationOutcome; detail: AuditDetail; sent?: SendResult }
  | { error: MailtrixError };

/**
 * Carries out one claimed operation, once. Everything that waits, logs in or reads comes before `dispatch`; what happens
 * after it is either certain or `unknown` and never repeated.
 */
export async function execute(deps: ExecutorDeps, claimed: Claimed, work: Work, account: AccountConfig, settings: WriteSettings, stop?: AbortSignal): Promise<Execution> {
  const limit = AbortSignal.timeout(deps.timeoutMs);
  const signal = stop ? AbortSignal.any([stop, limit]) : limit;
  const about: AuditDetail = claimed.payloadSha256 === null ? {} : { payload_sha256: claimed.payloadSha256 };
  let dispatched = false;
  let closed = false;
  /** Set when a checkpoint has thrown. A test ends the process there, so nothing after it may be sent or stored. */
  let death: { reason: unknown } | null = null;
  const reach = async (name: Parameters<ExecutorDeps['checkpoint']>[0]) => {
    try { await deps.checkpoint(name); } catch (reason) { death = { reason }; throw reason; }
  };
  const dispatchWith = (detail: AuditDetail): Dispatch => async () => {
    const assertOpen = () => {
      if (closed || death || signal.aborted) throw new DispatchRefused('timeout', 'the time for the operation has run out');
      deps.assertAlive?.();
    };
    await reach('operation.before_dispatch');
    await immediateWithRetry(deps.db, () => { assertOpen(); dispatchNow(deps.db, deps.actor, claimed, deps.now(), { ...about, ...detail }); });
    dispatched = true;
    await reach('operation.dispatched');
    // The commit is the last moment at which another process can object. Only the own time limit can still pass.
    assertOpen();
  };

  let end: End;
  const running = perform(deps, work, account, settings, dispatchWith, signal);
  try {
    end = await Promise.race([running, overtime(signal)]);
  } catch (error) {
    end = failure(error, dispatched, signal.aborted);
  } finally {
    closed = true;
    running.catch(() => {});
  }
  if (!death && dispatched) await reach('operation.answered').catch(() => {});
  if (death) throw (death as { reason: unknown }).reason;
  return finish(deps, claimed, end, about);
}

async function overtime(signal: AbortSignal): Promise<never> {
  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  await delay(LAST_WORD_MS, undefined, { ref: false });
  throw new Overtime();
}
/** Nobody knows how far the writer came. */
class Overtime extends MailtrixError { constructor() { super('timeout', 'the operation took too long'); } }

function failure(error: unknown, dispatched: boolean, stopped: boolean): End {
  if (error instanceof PartialChange) return { outcome: 'partial', detail: {} };
  if (error instanceof DispatchRefused) return { error };
  if (dispatched && (!(error instanceof MailtrixError) || error instanceof Overtime || error.code === 'outcome_unknown')) return { outcome: 'unknown', detail: {} };
  if (error instanceof MailtrixError) return { error };
  return { error: stopped ? new MailtrixError('timeout', 'the operation was stopped') : new MailtrixError('protocol_error', 'the operation failed') };
}

async function perform(deps: ExecutorDeps, work: Work, account: AccountConfig, settings: WriteSettings, dispatchWith: (detail: AuditDetail) => Dispatch, signal: AbortSignal): Promise<End> {
  if (!('target' in work || 'recipients' in work)) {
    await deps.kenotex.create(work.kind, work.content, dispatchWith({}), signal);
    return { outcome: 'done', detail: {} };
  }
  const writer = deps.writers.connect(account, settings, signal);
  try {
    if ('recipients' in work) return await deliver(writer, work, work.kind, account, dispatchWith);
    return { outcome: await change(writer, work, dispatchWith({})), detail: {} };
  } finally {
    // The result is known. A connection that does not close cannot change it.
    await writer.close().catch(() => {});
  }
}

function change(writer: MailWriter, work: Extract<Work, { target: unknown }>, dispatch: Dispatch): Promise<ActionResult> {
  switch (work.kind) {
    case 'label': return writer.applyLabel(work.target, work.label, dispatch);
    case 'archive': return writer.archive(work.target, dispatch);
    case 'quarantine': return writer.quarantine(work.target, dispatch);
    case 'delete': return work.permanent ? writer.erase(work.target, dispatch) : writer.trash(work.target, dispatch);
  }
}

async function deliver(writer: MailWriter, { content, recipients, subject, folder }: MessageWork, kind: 'send' | 'forward' | 'save_draft', account: AccountConfig, dispatchWith: (detail: AuditDetail) => Dispatch): Promise<End> {
  const mime = await buildMime(content, subject, recipients);
  const message = { mime, parts: { mime, files: [] }, subject, from: content.from, recipients: recipients.map(({ address }) => address), thread: account.provider === 'gmail' ? content.thread : null, folder, sentCopy: content.sent_copy };
  const dispatch: MessageDispatch = Object.assign(dispatchWith({ mime_sha256: createHash('sha256').update(mime).digest('hex'), recipients: recipients.length }), {
    prepare: async () => notImplemented('sending in several requests'), release: async () => notImplemented('sending in several requests'),
  });
  if (kind === 'save_draft') { await writer.saveDraft(message, dispatch); return { outcome: 'done', detail: {} }; }
  const sent = await writer.send(message, dispatch);
  return { outcome: 'done', detail: { refused_recipients: sent.refusedRecipients.length, sent_copy: sent.sentCopy }, sent };
}

/**
 * Stores the end under the same claim. A row that somebody else has ended keeps that end, and only the log learns what happened.
 * A refusal adds nothing to an end that is in the log already. A row that went with its account may have none there yet.
 */
async function finish(deps: ExecutorDeps, { op }: Claimed, end: End, about: AuditDetail): Promise<Execution> {
  const { db, actor } = deps;
  const error = 'error' in end ? end.error : null;
  const own: OperationOutcome = 'error' in end ? `failed:${end.error.code}` : end.outcome;
  const refused = error instanceof DispatchRefused;
  const detail: AuditDetail = { ...about, ...('error' in end ? (end.error.refusal ? { refusal: end.error.refusal } : {}) : end.detail) };
  const stored = await immediateWithRetry(db, () => {
    deps.assertAlive?.();
    const now = deps.now();
    const row = getOperation(db, op.id);
    if (refused) audit(db, actor, 'operation.refused', op, now, own, detail);
    if (row?.state !== 'running' || row.claim !== op.claim) {
      if (!refused || (!row && !isEndLogged(db, op.id))) audit(db, actor, 'operation.finished', op, now, own, { ...detail, late: true });
      return row && { state: row.state, outcome: row.outcome };
    }
    if (error) failOperation(db, actor, row, error.code, now, deps.retryAt?.(error, row.attempts) ?? null, detail);
    else endOperation(db, actor, row, own, now, detail);
    const { state, outcome } = getOperation(db, op.id)!;
    return { state, outcome };
  }).catch((failed: unknown) => {
    deps.assertAlive?.();
    if (!(failed instanceof MailtrixError)) throw failed;
    throw new MailtrixError('outcome_unknown', 'the result could not be stored; look into the mailbox before you ask again');
  });
  return { ...(stored ?? { state: stateOf(own), outcome: own }), refusedRecipients: ('sent' in end ? end.sent?.refusedRecipients : undefined) ?? [], sentCopy: ('sent' in end ? end.sent?.sentCopy : undefined) ?? null };
}
