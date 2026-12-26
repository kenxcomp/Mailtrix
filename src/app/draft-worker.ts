import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DRAFT_JSON_SCHEMA, draftPrompt, type Notes } from '../compose/prompt.ts';
import { cleanText } from '../compose/text.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { draftAnswerSchema } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock } from '../domain/ports.ts';
import type { AccountConfig } from '../domain/types.ts';
import {
  claimDraft, finishDraft, getDraft, markSaveQueued, nextUnwritten, recoverDrafts, releaseDraft, unsavedDrafts, type StoredDraft, type WrittenText,
} from '../storage/drafts.ts';
import { endWorkOfWithdrawnRules } from '../storage/operations.ts';
import { readSource } from '../storage/source-messages.ts';
import type { Owner, Writer } from '../storage/writer.ts';
import { invalidOutput, parseJson } from '../triage/llm/answer.ts';
import type { Question } from '../triage/ports.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { queueSave, refusable } from './drafts.ts';

const question = (messageId: number | null, notes: Notes): Question<string> => ({
  purpose: 'draft', messageId, schema: DRAFT_JSON_SCHEMA,
  prompt: (content) => draftPrompt(notes, content),
  parse(text, clean) {
    const body = cleanText(clean(parseJson(draftAnswerSchema, text).body, LIMITS.draftModelMaxChars));
    if (body.trim() === '') throw invalidOutput('the model wrote nothing');
    return body;
  },
});

/** Writes the notes out, or uses them as they are. Rejects only when `signal` aborts, the account changed or storage fails. */
export async function writeOut(runner: LlmRunner, owner: Owner, messageId: number | null, notes: Notes, signal: AbortSignal): Promise<WrittenText> {
  const result = await runner.ask(owner, question(messageId, notes), signal);
  if (result.answer !== null) return { text: result.answer, engine: 'llm', fallbackReason: null };
  // `backfill` belongs to triage and never comes from a question.
  return fallback(notes.intent, result.reason === null || result.reason === 'backfill' ? 'no_model' : result.reason);
}
const fallback = (intent: string, reason: NonNullable<WrittenText['fallbackReason']>): WrittenText => ({ text: intent, engine: 'template', fallbackReason: reason });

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

  /** True if an operation was queued. */
  async run(signal: AbortSignal, stop: AbortSignal): Promise<boolean> {
    const { id } = this.#owner;
    if (!this.#recovered) {
      // What an earlier generation of this account had claimed. It can no longer store anything.
      if (nextUnwritten(this.#db, id, Infinity)) await this.#writer.run(this.#owner, () => recoverDrafts(this.#db, id));
      this.#recovered = true;
    }
    while (!signal.aborted && !stop.aborted && nextUnwritten(this.#db, id, this.#now())) await this.#writeNext(signal);
    if (signal.aborted || unsavedDrafts(this.#db, id).length === 0) return false;
    await this.#writer.run(this.#owner, () => { for (const draft of unsavedDrafts(this.#db, id)) this.#save(draft); });
    return true;
  }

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
      const written = await writeOut(this.#runner, this.#owner, draft.messageId, { kind: draft.kind, author: draft.createdBy, intent: draft.intent!, source }, signal);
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
