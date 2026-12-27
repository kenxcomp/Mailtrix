import type { DatabaseSync } from 'node:sqlite';
import { localDay } from '../digest/catalog.ts';
import type { EgressPolicy } from '../domain/contracts/enums.ts';
import type { LlmRequest } from '../domain/types.ts';
import { getProfile } from './accounts.ts';
import { writeAudit, type AuditActor, type AuditDetail } from './audit.ts';
import type { Owner, Writer } from './writer.ts';

type EgressState = { policy: EgressPolicy; profile: ReturnType<typeof getProfile>; preferences: string[]; instructions: string };
type EgressPlan = { kind: 'refuse'; why: 'denied' | 'changed' } | { kind: 'send'; request: LlmRequest; audit: AuditDetail };

/** What leaves for a model: decided on the state of that moment, counted against the daily limit and recorded, in one transaction. */
export class EgressStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #now: () => Date;
  readonly #actor: AuditActor;
  readonly #instructions: () => string;
  /** `instructions` gives the text in force at that moment. */
  constructor(db: DatabaseSync, writer: Writer, now: () => Date, actor: AuditActor, instructions: () => string) {
    this.#db = db; this.#writer = writer; this.#now = now; this.#actor = actor; this.#instructions = instructions;
  }

  egressState(accountId: string): EgressState {
    const row = this.#db.prepare('SELECT egress_policy, llm_profile_id FROM accounts WHERE id = ?').get(accountId);
    const profileId = (row?.['llm_profile_id'] ?? null) as string | null;
    return {
      policy: (row?.['egress_policy'] ?? 'local_only') as EgressPolicy, profile: profileId === null ? null : getProfile(this.#db, profileId),
      preferences: this.#db.prepare('SELECT text FROM preferences ORDER BY id').all().map((r) => String(r['text'])),
      instructions: this.#instructions(),
    };
  }

  authorize(owner: Owner, plan: (state: EgressState) => EgressPlan): Promise<{ kind: 'send'; request: LlmRequest } | { kind: 'refuse'; why: 'denied' | 'changed' | 'limit' }> {
    return this.#writer.run(owner, () => {
      const state = this.egressState(owner.id);
      const result = plan(state);
      if (result.kind === 'refuse') return result;
      const profile = state.profile!;
      const now = this.#now();
      const counted = this.#db.prepare(`INSERT INTO llm_usage (day, account_id, profile_id, calls) VALUES (?, ?, ?, 1)
        ON CONFLICT (day, account_id, profile_id) DO UPDATE SET calls = calls + 1 WHERE calls < ?`).run(localDay(now), owner.id, profile.id, profile.dailyLimit);
      if (counted.changes === 0) return { kind: 'refuse', why: 'limit' };
      writeAudit(this.#db, { at: now.getTime(), actor: this.#actor, event: 'llm.request', accountId: owner.id, detail: result.audit });
      return { kind: 'send', request: result.request };
    });
  }
}
