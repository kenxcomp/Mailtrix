import type { EgressPolicy } from '../domain/contracts/enums.ts';
import type { LlmPurpose } from '../domain/contracts/writes.ts';
import type { LlmProfile, LlmRequest, TriageDecision } from '../domain/types.ts';
import type { PromptMail } from './prompt.ts';
import type { Rule, TriageSubject } from './rule-engine.ts';

export interface Owner { id: string; generation: string }

export interface TriageJob {
  messageId: number;
  origin: 'live' | 'backfill';
  /** Earlier starts that did not finish. */
  unfinishedStarts: number;
  subject: TriageSubject;
  mail: PromptMail;
}

/** What decides whether and where mail may be sent, as stored at this moment. */
export interface EgressState { policy: EgressPolicy; profile: LlmProfile | null; preferences: string[]; /** The text in force. */ instructions: string }

export type EgressPlan =
  | { kind: 'refuse'; why: 'denied' | 'changed' }
  | { kind: 'send'; request: LlmRequest; audit: Record<string, string | number | null> };

/** Decides, counts and records each request to a model. One for the daemon and one for a command. */
export interface EgressAuthorizer {
  egressState(accountId: string): EgressState;
  /** One transaction: reads the state, asks `plan`, then writes the audit row and counts the call. */
  authorize(owner: Owner, plan: (state: EgressState) => EgressPlan): Promise<{ kind: 'send'; request: LlmRequest } | { kind: 'refuse'; why: 'denied' | 'changed' | 'limit' }>;
}

/** One thing that a model is asked. */
export interface Question<T> {
  purpose: LlmPurpose; messageId: number | null;
  /** The answer's form, for providers that can enforce it. `state` is what the attempt was authorized with, as for the other two. */
  schema(state: EgressState): object;
  /** `content` says how much of a mail may leave. Null if that is too little to ask. */
  prompt(content: 'full' | 'metadata', state: EgressState): LlmRequest | null;
  /** Throws `llm_invalid_output`. `clean` takes the key of the request out of a text and applies its limit. */
  parse(text: string, clean: (text: string, maxChars: number) => string, state: EgressState): T;
  /** Asked after the last wait, right before each request. Throws to stop the question for good. Without it only the rules of the account count. */
  assertWanted?(): void;
}

/** `hidden`: an alert that the severity asks for stays away on the user's standing instructions. */
export interface TriageOutcome extends TriageDecision { hidden: boolean }

export interface TriageStore {
  /** Marks the next job `running`. Live mail comes first. */
  claim(owner: Owner): Promise<TriageJob | null>;
  /** Returns an unfinished job. `uncounted` when it was stopped on purpose. */
  release(owner: Owner, messageId: number, uncounted: boolean): Promise<void>;
  /** Result, job state and notification row in one transaction. `decide` gets the rules of that moment. */
  commit(owner: Owner, messageId: number, profileId: string | null, decide: (rules: readonly Rule[]) => TriageOutcome): Promise<void>;
}

export type RunnerCheckpoint = 'llm.before_authorize' | 'llm.after_authorize';
export type TriageCheckpoint = 'triage.started' | 'triage.before_commit' | 'triage.after_commit' | RunnerCheckpoint;
