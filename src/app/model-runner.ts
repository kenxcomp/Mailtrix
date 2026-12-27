import { LIMITS } from '../domain/contracts/limits.ts';
import { EgressStorage } from '../storage/egress.ts';
import { Writer } from '../storage/writer.ts';
import { createLlmClient } from '../triage/llm/clients.ts';
import { LlmRunner } from '../triage/runner.ts';
import { instructionsInForce } from './instruction-state.ts';
import type { ServiceContext } from './service-context.ts';

/** Asks models for a command, under the same rules as the daemon. */
export function commandRunner({ db, home, clock, credentials, http, timings }: ServiceContext): LlmRunner {
  return new LlmRunner({
    egress: new EgressStorage(db, new Writer(db, () => {}), () => clock.now(), 'cli', () => instructionsInForce(db, home).text), credentials, createClient: createLlmClient, http, clock,
    timings: { attemptMs: timings.llmTimeoutMs ?? LIMITS.llmTimeoutMs, totalMs: timings.llmTotalMs ?? LIMITS.llmTotalMs }, checkpoint: async () => {},
  });
}
