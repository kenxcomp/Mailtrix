import { setTimeout as delay } from 'node:timers/promises';
import type { EgressPolicy, FallbackReason } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import type { LlmProfile, LlmRequest } from '../domain/types.ts';
import { withoutKey } from './llm/answer.ts';
import type { ModelClientFactory } from './llm/clients.ts';
import { mayRunHere, runsOnThisMachine } from './llm/locality.ts';
import type { EgressAuthorizer, EgressPlan, EgressState, Owner, Question, RunnerCheckpoint } from './ports.ts';

const RETRY_DELAYS_MS = [250, 500];
/** Bound on starting over because the profile was changed during an attempt. */
const MAX_CHANGES = 3;

export interface RunnerDeps {
  egress: EgressAuthorizer; credentials: CredentialStore; createClient: ModelClientFactory; http: HttpTransport; clock: Clock;
  timings: { attemptMs: number; totalMs: number };
  checkpoint: (name: RunnerCheckpoint) => Promise<void>;
}

/** Why no answer exists. `reason` is null when no model is assigned. */
export type RunResult<T> = { answer: T; profileId: string } | { answer: null; reason: FallbackReason | null };

/** How much of a mail may go to a destination (plan section 6.7), or null when nothing may. */
export function allowedContent(policy: EgressPolicy, local: boolean): 'full' | 'metadata' | null {
  if (local || policy === 'cloud_full') return 'full';
  return policy === 'cloud_metadata' ? 'metadata' : null;
}

class Fallback extends Error {
  readonly reason: FallbackReason | null;
  constructor(reason: FallbackReason | null) { super('fallback'); this.reason = reason; }
}

/** What `assertWanted` threw. Nothing repeats or explains it on its way out. */
class Stopped extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) { super('stopped'); this.reason = reason; }
}

/** Asks the assigned model one question. Every attempt is authorized on its own, right before it is sent. */
export class LlmRunner {
  readonly #deps: RunnerDeps;
  readonly #pausedUntil = new Map<string, number>();
  constructor(deps: RunnerDeps) { this.#deps = deps; }

  hasModel(owner: Owner): boolean { return this.#deps.egress.egressState(owner.id).profile !== null; }

  /** Rejects only when `signal` aborts, the account changed, storage fails or the question is not wanted any more: then with what its `assertWanted` threw. */
  async ask<T>(owner: Owner, question: Question<T>, signal: AbortSignal): Promise<RunResult<T>> {
    try {
      const { profile } = this.#deps.egress.egressState(owner.id);
      if (!profile) return { answer: null, reason: null };
      const pauseKey = `${owner.id}\n${profile.id}`;
      if ((this.#pausedUntil.get(pauseKey) ?? 0) > this.#deps.clock.now().getTime()) return { answer: null, reason: 'llm_paused' };
      return await this.#withRetries(owner, question, pauseKey, signal);
    } catch (error) {
      if (error instanceof Fallback) return { answer: null, reason: error.reason };
      if (error instanceof Stopped) throw error.reason;
      throw error;
    }
  }

  async #withRetries<T>(owner: Owner, question: Question<T>, pauseKey: string, signal: AbortSignal): Promise<RunResult<T>> {
    const deadline = performance.now() + this.#deps.timings.totalMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#attempt(owner, question, signal, deadline);
      } catch (error) {
        if (error instanceof Stopped) throw error;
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

  async #attempt<T>(owner: Owner, question: Question<T>, signal: AbortSignal, deadline: number): Promise<RunResult<T>> {
    const { egress, http, createClient, timings, checkpoint } = this.#deps;
    for (let changes = 0; changes <= MAX_CHANGES; changes += 1) {
      await checkpoint('llm.before_authorize');
      const before = egress.egressState(owner.id);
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
      let authorized = before;
      const result = await egress.authorize(owner, (state) => { authorized = state; return plan(state, profile, local, question); });
      if (result.kind === 'refuse') {
        if (result.why === 'changed') continue;
        throw new Fallback(result.why === 'limit' ? 'llm_daily_limit' : 'egress_denied');
      }
      await checkpoint('llm.after_authorize');
      const client = createClient(profile, key, http, question.schema(authorized));
      // Nothing may wait between this and the request.
      try { question.assertWanted?.(); } catch (error) { throw new Stopped(error); }
      const text = await client.complete(result.request, limit);
      return { answer: question.parse(text, withoutKey(key), authorized), profileId: profile.id };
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
function plan(state: EgressState, checked: LlmProfile, local: boolean, question: Question<unknown>): EgressPlan {
  if (state.profile?.id !== checked.id || state.profile.generation !== checked.generation) return { kind: 'refuse', why: 'changed' };
  const content = allowedContent(state.policy, local);
  const request = content === null ? null : question.prompt(content, state);
  if (request === null) return { kind: 'refuse', why: 'denied' };
  return { kind: 'send', request, audit: { message_id: question.messageId, purpose: question.purpose, ...auditDetail(checked, state.policy, local, request) } };
}

export function auditDetail(profile: LlmProfile, policy: string, local: boolean, request: LlmRequest): Record<string, string | number> {
  return {
    profile: profile.id, host: new URL(profile.baseUrl).host, policy, destination: local ? 'local' : 'cloud',
    bytes: Buffer.byteLength(request.system) + Buffer.byteLength(request.user),
  };
}
