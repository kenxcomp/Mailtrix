import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { finishedBody } from '../compose/body.ts';
import { outgoingMessage } from '../compose/outgoing.ts';
import { DRAFT_JSON_SCHEMA, draftPrompt, type Notes } from '../compose/prompt.ts';
import { cleanText } from '../compose/text.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { draftAnswerSchema } from '../domain/contracts/write-schemas.ts';
import { dedupKey } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock } from '../domain/ports.ts';
import type { AccountConfig } from '../domain/types.ts';
import { getAccount } from '../storage/accounts.ts';
import {
  claimDraft, finishDraft, getDraft, markSaveQueued, nextDraftClaimEnd, nextUnwritten, recoverDrafts, releaseDraft, unsavedDrafts, type StoredDraft, type WrittenText,
} from '../storage/drafts.ts';
import { endExpiredClaims, endWorkOfWithdrawnRules, isTaken, queueOperation } from '../storage/operations.ts';
import { readSource } from '../storage/source-messages.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import type { Owner, Writer } from '../storage/writer.ts';
import { backoffDelay } from '../sync/backoff.ts';
import { invalidOutput, parseJson } from '../triage/llm/answer.ts';
import type { Question } from '../triage/ports.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { draftsFolder, refusable } from './drafts.ts';
import { assertComplete } from './requests.ts';
import { required } from './service-context.ts';

type Content = 'full' | 'metadata';
/** `most`: what may be in the question even if the account allows more. `asks` hears what is in it, each time that it is made. */
const question = (messageId: number | null, notes: Notes, most: Content, asks: (level: Content) => void): Question<string> => ({
  purpose: 'draft', messageId, schema: () => DRAFT_JSON_SCHEMA,
  prompt(content, { instructions }) {
    const level = most === 'metadata' ? most : content;
    asks(level);
    return draftPrompt(notes, level, instructions);
  },
  parse(text, clean) {
    const body = cleanText(clean(parseJson(draftAnswerSchema, text).body, LIMITS.draftModelMaxChars));
    if (body.trim() === '') throw invalidOutput('the model wrote nothing');
    try { finishedBody({ kind: 'new', text: body, includeQuote: false, bodyFormat: notes.bodyFormat, attachments: [] }, null); } catch { throw invalidOutput('the model wrote Markdown that cannot be used'); }
    return body;
  },
});

/** `usedMail`: a model wrote it with the body of the source before it, so it can repeat that. */
export interface WrittenOut { written: WrittenText; usedMail: boolean }
/** Writes the notes out, or uses them as they are. Rejects only when `signal` aborts, the account changed or storage fails. */
export async function writeOut(runner: Pick<LlmRunner, 'ask'>, owner: Owner, messageId: number | null, notes: Notes, signal: AbortSignal, most: Content = 'full'): Promise<WrittenOut> {
  let level: Content = 'metadata';
  const result = await runner.ask(owner, question(messageId, notes, most, (asked) => { level = asked; }), signal);
  if (result.answer !== null) return { written: { text: result.answer, engine: 'llm', fallbackReason: null }, usedMail: notes.source !== null && (level as Content) === 'full' };
  // `backfill` belongs to triage and never comes from a question.
  return { written: fallback(notes.intent, result.reason === null || result.reason === 'backfill' ? 'no_model' : result.reason), usedMail: false };
}
const fallback = (intent: string, reason: NonNullable<WrittenText['fallbackReason']>): WrittenText => ({ text: intent, engine: 'template', fallbackReason: reason });

/** Queues the revision as it is. The operation holds its own copy. May throw a `Refusal`. */
export function queueSave(db: DatabaseSync, actor: 'cli' | 'daemon', draft: StoredDraft, now: number): void {
  assertComplete(draft);
  const account = required(getAccount(db, draft.accountId), 'account');
  const folder = draftsFolder(account, readWriteSettings(db, account.id));
  const key = dedupKey.save(draft.id, draft.revision);
  // A save of a dead process may still hold the key.
  endExpiredClaims(db, actor, account.id, now, (op) => now + backoffDelay(op.attempts, Math.random()));
  if (isTaken(db, account.id, key, now)) throw new MailtrixError('conflict', 'this revision is saved already, waits for it, or it is not known whether it was');
  const source = draft.messageId === null ? null : required(readSource(db, draft.messageId), 'message');
  const { content, recipients, subject } = outgoingMessage(draft, account, source, { sent_copy: 'provider', sent_folder: null }, { id: randomUUID(), now });
  // What the user saves is not the rule's any more.
  queueOperation(db, actor, { accountId: account.id, kind: 'save_draft', params: { content, recipients, subject, folder }, rule: actor === 'daemon' ? draft.rule : null, draftId: draft.id, messageId: draft.messageId, dedupKey: key }, now);
  markSaveQueued(db, draft.id);
}

/** Writes the drafts of agents and rules for one account, and queues the saves they asked for. */
export class DraftWorker {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #clock: Clock;
  readonly #runner: LlmRunner;
  readonly #owner: Owner;
  #recovered = false;
  constructor({ db, writer, clock, runner }: { db: DatabaseSync; writer: Writer; clock: Clock; runner: LlmRunner }, account: AccountConfig) {
    this.#db = db; this.#writer = writer; this.#clock = clock; this.#runner = runner;
    this.#owner = { id: account.id, generation: account.generation };
  }

  /** Writes the texts that are missing. */
  async write(signal: AbortSignal, stop: AbortSignal): Promise<void> {
    const { id } = this.#owner;
    if (!this.#recovered) {
      // What an earlier generation of this account had claimed. It can no longer store anything.
      if (nextUnwritten(this.#db, id, Infinity)) await this.#writer.run(this.#owner, () => recoverDrafts(this.#db, id));
      this.#recovered = true;
    }
    while (!signal.aborted && !stop.aborted && nextUnwritten(this.#db, id, this.#now())) await this.#writeNext(signal);
  }

  /** Queues the saves of the drafts that are complete. True if there was one. */
  async save(signal: AbortSignal): Promise<boolean> {
    const { id } = this.#owner;
    if (signal.aborted || unsavedDrafts(this.#db, id).length === 0) return false;
    await this.#writer.run(this.#owner, () => { for (const draft of unsavedDrafts(this.#db, id)) this.#save(draft); });
    return true;
  }

  /** When time alone makes a draft due, or null: its claim runs out. That needs a claim that could not be given back after a failure. */
  nextDue(): number | null { return nextDraftClaimEnd(this.#db, this.#owner.id, this.#now()); }

  #now(): number { return this.#clock.now().getTime(); }

  async #writeNext(signal: AbortSignal): Promise<void> {
    const claim = randomUUID();
    const draft = await this.#writer.run(this.#owner, () => {
      const now = this.#now();
      endWorkOfWithdrawnRules(this.#db, 'daemon', now, { running: false });
      const next = nextUnwritten(this.#db, this.#owner.id, now);
      if (next && next.starts >= LIMITS.draftMaxStarts) { finishDraft(this.#db, next, fallback(next.intent!, 'repeated_crash'), now); return null; }
      if (next) claimDraft(this.#db, next.id, claim, now + LIMITS.operationClaimMs);
      return next;
    });
    if (!draft) return;
    try {
      const source = draft.messageId === null ? null : readSource(this.#db, draft.messageId);
      const { written } = await writeOut(this.#runner, this.#owner, draft.messageId, { kind: draft.kind, author: draft.createdBy, intent: draft.intent!, source, bodyFormat: draft.bodyFormat }, signal);
      await this.#writer.run(this.#owner, () => {
        endWorkOfWithdrawnRules(this.#db, 'daemon', this.#now(), { running: false });
        const current = getDraft(this.#db, draft.id);
        // Discarded meanwhile, by the user or with its rule.
        if (current?.state === 'generating' && current.claim === claim) finishDraft(this.#db, current, written, this.#now());
      });
    } catch (error) {
      await this.#writer.run(this.#owner, () => releaseDraft(this.#db, draft.id, claim, signal.aborted)).catch(() => {});
      if (!signal.aborted) throw error;
    }
  }

  /** Once for each draft. A save that fails, or cannot be made, waits for the user. */
  #save(draft: StoredDraft): void {
    const about = { actor: 'daemon', now: this.#now(), accountId: draft.accountId, messageId: draft.messageId, draft: draft.id } as const;
    try {
      refusable(this.#db, about, () => queueSave(this.#db, 'daemon', draft, about.now));
    } catch (error) {
      if (!(error instanceof MailtrixError)) throw error;
    }
    markSaveQueued(this.#db, draft.id);
  }
}
