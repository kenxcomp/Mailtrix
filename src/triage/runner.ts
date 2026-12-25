import { setTimeout as delay } from 'node:timers/promises';
import type { EgressPolicy, FallbackReason } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { ModelAnswer } from '../domain/contracts/schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, LlmClientFactory } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import type { LlmProfile, LlmRequest } from '../domain/types.ts';
import { parseAnswer } from './llm/answer.ts';
import { mayRunHere, runsOnThisMachine } from './llm/locality.ts';
import type { EgressState, Owner, TriageCheckpoint, TriageJob, TriageStore } from './ports.ts';
import { buildPrompt } from './prompt.ts';

const RETRY_DELAYS_MS = [250, 500];
/** Bound on starting over because the profile was changed during an attempt. */
const MAX_CHANGES = 3;

export interface RunnerDeps {
  store: TriageStore; credentials: CredentialStore; createClient: LlmClientFactory; http: HttpTransport; clock: Clock;
  timings: { attemptMs: number; totalMs: number };
  checkpoint: (name: TriageCheckpoint) => Promise<void>;
}

/** Why no answer exists. `reason` is null when no model is assigned. */
export type RunResult = { answer: ModelAnswer; profileId: string } | { answer: null; reason: FallbackReason | null };

/** How much of a mail may go to a destination (plan section 6.7), or null when nothing may. */
export function allowedContent(policy: EgressPolicy, local: boolean): 'full' | 'metadata' | null {
  if (local || policy === 'cloud_full') return 'full';
  return policy === 'cloud_metadata' ? 'metadata' : null;
}

class Fallback extends Error {
  readonly reason: FallbackReason | null;
  constructor(reason: FallbackReason | null) { super('fallback'); this.reason = reason; }
}

/** Asks the assigned model about one message. Every attempt is authorized on its own, right before it is sent. */
export class LlmRunner {
  readonly #deps: RunnerDeps;
  readonly #pausedUntil = new Map<string, number>();
  constructor(deps: RunnerDeps) { this.#deps = deps; }

  /** Rejects only when `signal` aborts, the account changed or storage fails. */
  async ask(owner: Owner, job: TriageJob, signal: AbortSignal): Promise<RunResult> {
    try {
      const { profile } = this.#deps.store.egressState(owner.id);
      if (!profile) return { answer: null, reason: null };
      if (job.origin === 'backfill') return { answer: null, reason: 'backfill' };
      if (job.unfinishedStarts >= LIMITS.triageMaxStarts) return { answer: null, reason: 'repeated_crash' };
      const pauseKey = `${owner.id}\n${profile.id}`;
      if ((this.#pausedUntil.get(pauseKey) ?? 0) > this.#deps.clock.now().getTime()) return { answer: null, reason: 'llm_paused' };
      return await this.#withRetries(owner, job, pauseKey, signal);
    } catch (error) {
      if (error instanceof Fallback) return { answer: null, reason: error.reason };
      throw error;
    }
  }

  async #withRetries(owner: Owner, job: TriageJob, pauseKey: string, signal: AbortSignal): Promise<RunResult> {
    const deadline = performance.now() + this.#deps.timings.totalMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { text, profileId } = await this.#attempt(owner, job, signal, deadline);
        return { answer: parseAnswer(text), profileId };
      } catch (error) {
        signal.throwIfAborted();
        const code = error instanceof MailtrixError ? error.code : null;
        if (code === 'llm_invalid_output') throw new Fallback(code);
        if (code !== 'llm_unavailable') throw error;
      }
      const wait = RETRY_DELAYS_MS[attempt] ?? 0;
      if (attempt >= LIMITS.llmMaxRetries || performance.now() + wait >= deadline) {
        this.#pausedUntil.set(pauseKey, this.#deps.clock.now().getTime() + LIMITS.llmPauseMs);
        throw new Fallback('llm_unavailable');
      }
      await delay(wait, undefined, { signal });
    }
  }

  async #attempt(owner: Owner, job: TriageJob, signal: AbortSignal, deadline: number): Promise<{ text: string; profileId: string }> {
    const { store, http, createClient, timings, checkpoint } = this.#deps;
    for (let changes = 0; changes <= MAX_CHANGES; changes += 1) {
      await checkpoint('llm.before_authorize');
      const before = store.egressState(owner.id);
      const profile = before.profile;
      if (!profile) throw new Fallback(null);
      // Spares the Keychain and the model service when the answer cannot change.
      if (!mayRunHere(profile) && allowedContent(before.policy, false) === null) throw new Fallback('egress_denied');
      // Whole milliseconds, because `AbortSignal.timeout` rejects anything else.
      const left = Math.max(1, Math.ceil(deadline - performance.now()));
      const limit = AbortSignal.any([signal, AbortSignal.timeout(Math.min(timings.attemptMs, left))]);
      const key = await this.#key(profile);
      const local = await runsOnThisMachine(profile, key, http, limit);
      signal.throwIfAborted();
      const result = await store.authorize(owner, (state) => plan(state, profile, local, job));
      if (result.kind === 'refuse') {
        if (result.why === 'changed') continue;
        throw new Fallback(result.why === 'limit' ? 'llm_daily_limit' : 'egress_denied');
      }
      await checkpoint('llm.after_authorize');
      return { text: await createClient(profile, key, http).complete(result.request, limit), profileId: profile.id };
    }
    throw new MailtrixError('llm_unavailable', 'the model profile keeps changing');
  }

  async #key(profile: LlmProfile): Promise<Secret | null> {
    if (profile.credentialRef === null) return null;
    try {
      return await this.#deps.credentials.get(profile.credentialRef);
    } catch (error) {
      if (error instanceof MailtrixError && (error.code === 'credential_missing' || error.code === 'credential_unavailable')) {
        // The profile may have been removed or changed since it was read.
        throw new Fallback(error.code);
      }
      throw error;
    }
  }
}

/** Decides on the state inside the authorizing transaction, not on what was read before it. */
function plan(state: EgressState, checked: LlmProfile, local: boolean, job: TriageJob): ReturnType<Parameters<TriageStore['authorize']>[1]> {
  if (state.profile?.id !== checked.id || state.profile.generation !== checked.generation) return { kind: 'refuse', why: 'changed' };
  const content = allowedContent(state.policy, local);
  if (content === null) return { kind: 'refuse', why: 'denied' };
  const request = buildPrompt(job.mail, state.preferences, content === 'full');
  return { kind: 'send', request, audit: { message_id: job.messageId, ...auditDetail(checked, state.policy, local, request) } };
}

export function auditDetail(profile: LlmProfile, policy: string, local: boolean, request: LlmRequest): Record<string, string | number> {
  return {
    profile: profile.id, host: new URL(profile.baseUrl).host, policy, destination: local ? 'local' : 'cloud',
    bytes: Buffer.byteLength(request.system) + Buffer.byteLength(request.user),
  };
}
