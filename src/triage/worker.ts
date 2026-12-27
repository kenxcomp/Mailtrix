import { LIMITS } from '../domain/contracts/limits.ts';
import type { ModelAnswer } from '../domain/contracts/schemas.ts';
import { ANSWER_JSON_SCHEMA, INSTRUCTED_ANSWER_JSON_SCHEMA, parseAnswer } from './llm/answer.ts';
import { hasInstructions } from './llm/instructions.ts';
import { decide } from './rule-engine.ts';
import type { Owner, Question, TriageCheckpoint, TriageJob, TriageStore } from './ports.ts';
import { buildPrompt } from './prompt.ts';
import type { LlmRunner, RunResult } from './runner.ts';
import { hidesAlert } from './suppression.ts';

export interface TriageDeps { store: TriageStore; runner: LlmRunner; checkpoint: (name: TriageCheckpoint) => Promise<void> }

/**
 * Works through the pending jobs of one account, one at a time. Returns how many were finished. `signal`
 * interrupts the current job, `stop` ends the loop before the next one.
 */
export async function triagePending({ store, runner, checkpoint }: TriageDeps, owner: Owner, signal: AbortSignal, stop: AbortSignal = signal): Promise<number> {
  for (let finished = 0; ; finished += 1) {
    const job = signal.aborted || stop.aborted ? null : await store.claim(owner);
    if (!job) return finished;
    try {
      await checkpoint('triage.started');
      const result = await judge(runner, owner, job, signal);
      await checkpoint('triage.before_commit');
      await store.commit(owner, job.messageId, result.answer ? result.profileId : null,
        (rules) => ({ ...decide(job.subject, rules, result.answer, result.answer ? null : result.reason), hidden: hidesAlert(job.subject, rules, result.answer, result.answer?.instructed ?? false) }));
    } catch (error) {
      // The first error is the one that matters. When returning the job fails too, the next start recovers it.
      await store.release(owner, job.messageId, signal.aborted).catch(() => {});
      if (signal.aborted) return finished;
      throw error;
    }
    await checkpoint('triage.after_commit');
  }
}

/** `instructed`: the user's standing instructions were in the question. */
type Judgement = ModelAnswer & { instructed: boolean };

/** Old mail costs no model, and neither does one that ended the process several times. */
async function judge(runner: LlmRunner, owner: Owner, job: TriageJob, signal: AbortSignal): Promise<RunResult<Judgement>> {
  const skipped = job.origin === 'backfill' ? 'backfill' : job.unfinishedStarts >= LIMITS.triageMaxStarts ? 'repeated_crash' : null;
  return skipped ? { answer: null, reason: runner.hasModel(owner) ? skipped : null } : runner.ask(owner, triageQuestion(job), signal);
}

const triageQuestion = ({ messageId, mail }: TriageJob): Question<Judgement> => ({
  purpose: 'triage', messageId, schema: ({ instructions }) => (hasInstructions(instructions) ? INSTRUCTED_ANSWER_JSON_SCHEMA : ANSWER_JSON_SCHEMA),
  prompt: (content, state) => buildPrompt(mail, state, content === 'full'),
  parse(text, clean, { instructions }) {
    const answer = parseAnswer(text);
    return { ...answer, instructed: hasInstructions(instructions), summary: clean(answer.summary, LIMITS.modelSummaryMaxChars), reason: clean(answer.reason, LIMITS.modelReasonMaxChars) };
  },
});
