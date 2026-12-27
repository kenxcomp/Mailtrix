import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Claimed } from '../actions/dispatch.ts';
import { execute } from '../actions/executor.ts';
import type { KenotexItems } from '../actions/ports.ts';
import { queuedWork, type Work } from '../actions/work.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { NEEDED_POLICY, policyCovers } from '../domain/contracts/writes.ts';
import { dueTime } from '../domain/deadline.ts';
import type { MailtrixError } from '../domain/errors.ts';
import type { Clock, MailWriterFactory } from '../domain/ports.ts';
import type { AccountConfig, WriteSettings } from '../domain/types.ts';
import { proposeItem } from '../kenotex/proposal.ts';
import { getStatus } from '../storage/accounts.ts';
import { kenotexCovers, readKenotexSettings } from '../storage/kenotex-settings.ts';
import {
  audit, claimOperation, endExpiredClaims, endOperation, endWorkOfWithdrawnRules, failedQuarantines, hasOpenOperations, nextClaimEnd, pendingOperations, type Operation,
} from '../storage/operations.ts';
import { readSource } from '../storage/source-messages.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import type { Owner, Writer } from '../storage/writer.ts';
import { backoffDelay, needsUser } from '../sync/backoff.ts';
import type { LlmRunner } from '../triage/runner.ts';
import type { EngineCheckpoint } from './engine.ts';
import { isItem, settleItem, type ItemOperation } from './rule-items.ts';
import { needsQuestion, requestQuarantine } from './rule-actions.ts';
import type { Vitals } from './vitals.ts';

/** How long after a failed quarantine by rule the user is still asked about the message. */
const ASK_WITHIN_MS = 24 * 60 * 60 * 1000;
/** Besides the retryable codes: the user can repair the login, and a changed account is a new start. */
const MAY_PASS: ReadonlySet<string> = new Set(['auth_failed', 'credential_missing', 'conflict']);

export interface ActionContext {
  home: string; db: DatabaseSync; writer: Writer; clock: Clock; random: () => number; vitals: Vitals; writers: MailWriterFactory; kenotex: KenotexItems; runner: LlmRunner;
  actionTimings: { operationMs: number; quarantineMs: number };
  reach: (name: EngineCheckpoint, accountId: string) => Promise<void>;
}
/** Nothing of the account is tried before `until`, which is infinite if only the user can end it. `code` says why. */
interface Hold { code: string; until: number }
interface Claim { claimed: Claimed; work: Work; settings: WriteSettings }

const isRuleQuarantine = (op: Operation): boolean => op.kind === 'quarantine' && op.rule !== null;

/** Carries out the waiting operations of one account, one after the other: those of rules and saves of drafts, never an approved one. */
export class ActionWorker {
  readonly #context: ActionContext;
  readonly #account: AccountConfig;
  readonly #owner: Owner;
  /** The mail service asked an operation to wait until then. */
  #heldUntil = 0;
  /** While it runs, a message that was moved can be stored at its old and its new place. */
  readonly #isSyncing: () => boolean;
  constructor(context: ActionContext, account: AccountConfig, isSyncing: () => boolean) {
    this.#context = context;
    this.#account = account;
    this.#owner = { id: account.id, generation: account.generation };
    this.#isSyncing = isSyncing;
  }

  /** Works off what is due. True if the mailbox is not as the last sync saw it: something was changed there, or a message was not where it should be. */
  async run(signal: AbortSignal, stop: AbortSignal): Promise<boolean> {
    const { home, db, clock, vitals, writers, kenotex, reach, actionTimings } = this.#context;
    let changed = false;
    while (!signal.aborted && !stop.aborted && hasOpenOperations(db, this.#owner.id, this.#now())) {
      const next = await this.#claim();
      // Only when nothing else waits, because a model can take its time.
      if (!next) { if (await this.#proposeNext(signal)) continue; else break; }
      const { op } = next.claimed;
      const { state, outcome } = await execute({
        home, db, actor: 'daemon', now: () => clock.now().getTime(), writers, kenotex, assertAlive: vitals.assertAlive, checkpoint: (name) => reach(name, this.#owner.id),
        timeoutMs: isRuleQuarantine(op) ? actionTimings.quarantineMs : actionTimings.operationMs, retryAt: (error, attempts) => this.#retryAt(op, error, attempts),
      }, next.claimed, next.work, this.#account, next.settings, signal);
      if (!isItem(op) && (state === 'done' || outcome === 'gone')) changed = true;
    }
    await this.#askAboutFailed();
    return changed;
  }

  /** When time alone gives this worker something to do, or null: an operation is due, also after a hold, or a claim runs out. */
  nextDue(): number | null {
    const { db } = this.#context;
    const now = this.#now();
    const hold = this.#heldBack(now);
    const due = Math.min(nextClaimEnd(db, this.#owner.id, now) ?? Infinity, ...pendingOperations(db, this.#owner.id).map((op) => this.#dueAt(op, now, hold)));
    return due === Infinity ? null : due;
  }

  #now(): number { return this.#context.clock.now().getTime(); }

  /** Kenotex does not depend on the mail service. */
  #dueAt(op: Operation, now: number, hold: Hold | null): number {
    const due = Math.max(dueTime(op.notBefore ?? 0, now), isItem(op) ? 0 : hold?.until ?? 0);
    return isRuleQuarantine(op) ? Math.min(due, deadlineOf(op, now)) : due;
  }

  /** Ends what is over, then takes the next operation, in one transaction with the checks of plan 3, section 6.5. */
  #claim(): Promise<Claim | null> {
    const { db, writer, random } = this.#context;
    return writer.run(this.#owner, () => {
      const now = this.#now();
      endWorkOfWithdrawnRules(db, 'daemon', now, { running: false });
      endExpiredClaims(db, 'daemon', this.#owner.id, now, (op) => now + backoffDelay(op.attempts, random()));
      const hold = this.#heldBack(now);
      for (const op of pendingOperations(db, this.#owner.id)) {
        // An alert waits for the end of this one, so it does not wait for long.
        if (isRuleQuarantine(op) && deadlineOf(op, now) <= now && (hold !== null || op.attempts > 0)) { endOperation(db, 'daemon', op, `failed:${hold?.code ?? 'timeout'}`, now); continue; }
        // An item without content waits for `#proposeNext`.
        if ((isItem(op) && op.params === null) || this.#dueAt(op, now, hold) > now) continue;
        const claim = this.#take(op, now);
        if (claim) return claim;
      }
      return null;
    });
  }

  #take(op: Operation, now: number): Claim | null {
    const { db } = this.#context;
    const settings = readWriteSettings(db, this.#owner.id);
    const refuse = (code: string): null => {
      audit(db, 'daemon', 'operation.refused', op, now, `failed:${code}`);
      endOperation(db, 'daemon', op, `failed:${code}`, now);
      return null;
    };
    if (!policyCovers(settings.policy, NEEDED_POLICY[op.kind])) return refuse('write_not_allowed');
    const work = queuedWork(op);
    if (!work) return refuse('invalid_input');
    const kenotexRevision = 'content' in work && 'revision' in work.content ? work.content.revision : null;
    if (kenotexRevision !== null && !kenotexCovers(readKenotexSettings(db), this.#owner.id)) return refuse('write_not_allowed');
    const claimed = claimOperation(db, op, randomUUID(), now + (isRuleQuarantine(op) ? LIMITS.quarantineClaimMs : LIMITS.operationClaimMs));
    return { claimed: { op: claimed, generation: this.#owner.generation, kenotexRevision, payloadSha256: null }, work, settings };
  }

  /** Finds out what the next item of a rule will be, without a transaction. A crash before it is stored repeats only the question. */
  async #proposeNext(signal: AbortSignal): Promise<boolean> {
    const { db, writer, runner } = this.#context;
    const isOpen = (op: Operation): op is ItemOperation => isItem(op) && op.params === null;
    const op = pendingOperations(db, this.#owner.id).find(isOpen);
    if (!op) return false;
    const source = readSource(db, op.messageId!)!;
    try {
      const item = await proposeItem(runner, this.#owner, source, op.kind === 'kenotex_event' ? 'event' : 'todo', this.#now(), signal);
      await writer.run(this.#owner, () => {
        const now = this.#now();
        endWorkOfWithdrawnRules(db, 'daemon', now, { running: false });
        const current = pendingOperations(db, this.#owner.id).filter(isOpen).find(({ id }) => id === op.id);
        // Ended meanwhile, by the user or with its rule.
        if (current) settleItem(db, current, source, item, now);
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    return true;
  }

  /** Whether nothing of this account is to be tried now, as in sync, or null. */
  #heldBack(now: number): Hold | null {
    const { state, errorCode, retryAfterUntil } = getStatus(this.#context.db, this.#owner.id);
    if (needsUser(state)) return { code: state, until: Infinity };
    const own = dueTime(this.#heldUntil, now);
    const until = Math.max(own, dueTime(retryAfterUntil ?? 0, now));
    return until > now ? { code: own > now ? 'rate_limited' : errorCode ?? 'rate_limited', until } : null;
  }

  #retryAt(op: Operation, error: MailtrixError, attempts: number): number | null {
    const now = this.#now();
    if (error.retryAfterMs !== null) this.#heldUntil = now + error.retryAfterMs;
    if (!error.retryable && !MAY_PASS.has(error.code)) return null;
    // Kenotex has read the request and refused it. Asking again, perhaps with a token it does not accept, helps nobody.
    if (isItem(op) && error.requestSent) return null;
    if (isRuleQuarantine(op) && deadlineOf(op, now) <= now) return null;
    return now + Math.max(backoffDelay(attempts, this.#context.random()), error.retryAfterMs ?? 0);
  }

  /** The rule could not move a dangerous mail, so the user decides. Not after an unclear end, which may have moved it. */
  async #askAboutFailed(): Promise<void> {
    const { db, writer } = this.#context;
    const find = () => failedQuarantines(db, this.#owner.id, this.#now() - ASK_WITHIN_MS).filter((op) => needsQuestion(db, op, this.#now()));
    // The question names the place of the mail. Whoever syncs calls this worker again at the end.
    const mayAsk = () => !this.#isSyncing() && policyCovers(readWriteSettings(db, this.#owner.id).policy, NEEDED_POLICY.quarantine);
    // The write lock is taken only if there is something to store.
    if (!mayAsk() || find().length === 0) return;
    await writer.run(this.#owner, () => { if (mayAsk()) for (const op of find()) requestQuarantine(db, readSource(db, op.messageId!)!, this.#now()); });
  }
}

/** From then on a quarantine by rule gets no further attempt. One from the future was made before the clock was set back. */
const deadlineOf = ({ createdAt }: Operation, now: number): number => dueTime(createdAt + LIMITS.quarantineWaitMs, now, now + LIMITS.quarantineWaitMs);
