import type { DatabaseSync } from 'node:sqlite';
import { finishedBody } from '../compose/body.ts';
import { DRAFT_JSON_SCHEMA, revisePrompt } from '../compose/prompt.ts';
import { cleanText } from '../compose/text.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { draftAnswerSchema } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { FallbackReason } from '../domain/contracts/enums.ts';
import type { AuditActor } from '../storage/audit.ts';
import { editDraft, getDraft, type StoredDraft } from '../storage/drafts.ts';
import { readSource } from '../storage/source-messages.ts';
import type { Owner } from '../storage/writer.ts';
import { invalidOutput, parseJson } from '../triage/llm/answer.ts';
import type { Question } from '../triage/ports.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { notes } from './drafts.ts';
import { assertReady } from './requests.ts';
import { required } from './service-context.ts';

/** Why there is no answer, as an error of the one who asked. Nothing was changed then. */
export function unanswered(reason: FallbackReason | null): MailtrixError {
  if (reason === null) return new MailtrixError('llm_unavailable', 'no model is assigned to this account');
  // The last two belong to work in the background.
  if (reason === 'llm_paused' || reason === 'backfill' || reason === 'repeated_crash') return new MailtrixError('llm_unavailable', 'the model did not answer a moment ago; try again later');
  return new MailtrixError(reason);
}

/** Has a model write the user's own text anew. Only that text and the wish go to it, not the original. `hasMail`: the text or the wish may repeat a body. Changes nothing. */
export async function revisedText(runner: Pick<LlmRunner, 'ask'>, owner: Owner, draft: StoredDraft & { hasMail?: boolean }, wish: string, signal: AbortSignal): Promise<string> {
  const question: Question<string> = {
    purpose: 'draft', messageId: draft.messageId, schema: () => DRAFT_JSON_SCHEMA,
    prompt: (content, { instructions }) => revisePrompt(draft, wish, content, instructions),
    parse(answer, clean) {
      const text = cleanText(clean(parseJson(draftAnswerSchema, answer).body, LIMITS.draftModelMaxChars));
      if (text.trim() === '') throw invalidOutput('the model wrote nothing');
      try { finishedBody({ kind: 'new', text, includeQuote: false, bodyFormat: draft.bodyFormat, attachments: [] }, null); } catch { throw invalidOutput('the model wrote Markdown that cannot be used'); }
      return text;
    },
  };
  const result = await runner.ask(owner, question, signal);
  if (result.answer === null) throw unanswered(result.reason);
  return result.answer;
}

/** What can be written anew, or an error that says why not. */
export function revisable(draft: StoredDraft, wish: string): string {
  assertReady(draft);
  if (draft.text.trim() === '') throw new MailtrixError('conflict', 'the draft has no text of its own yet');
  return notes(wish);
}

/** Stores the new text, unless the draft was changed while the model wrote. In a transaction of the caller. */
export function storeRevised(db: DatabaseSync, actor: AuditActor, seen: StoredDraft, text: string, now: number): void {
  const draft = required(getDraft(db, seen.id), 'draft');
  assertReady(draft);
  if (draft.revision !== seen.revision) throw new MailtrixError('conflict', 'the draft was changed while the model wrote');
  finishedBody({ ...draft, text }, draft.messageId === null ? null : readSource(db, draft.messageId));
  editDraft(db, actor, draft, { written: { text, engine: 'llm' } }, now);
}
