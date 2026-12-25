import { decide } from './rule-engine.ts';
import type { Owner, TriageCheckpoint, TriageStore } from './ports.ts';
import type { LlmRunner } from './runner.ts';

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
      const result = await runner.ask(owner, job, signal);
      await checkpoint('triage.before_commit');
      await store.commit(owner, job.messageId, result.answer ? result.profileId : null,
        (rules) => decide(job.subject, rules, result.answer, result.answer ? null : result.reason));
    } catch (error) {
      // The first error is the one that matters. When returning the job fails too, the next start recovers it.
      await store.release(owner, job.messageId, signal.aborted).catch(() => {});
      if (signal.aborted) return finished;
      throw error;
    }
    await checkpoint('triage.after_commit');
  }
}
