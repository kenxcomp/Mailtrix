import type { DatabaseSync } from 'node:sqlite';
import type { EgressPolicy } from '../domain/contracts/enums.ts';
import type { LlmRequest, TriageDecision } from '../domain/types.ts';
import { localDay } from '../digest/catalog.ts';
import { getProfile } from './accounts.ts';
import { writeAudit } from './audit.ts';
import { insertMessageNotification } from './notification-store.ts';
import { loadRulebook, type StoredRule } from './rulebook.ts';
import { loadSubject } from './subjects.ts';
import type { Owner, Writer } from './writer.ts';

type EgressState = { policy: EgressPolicy; profile: ReturnType<typeof getProfile>; preferences: string[] };
type EgressPlan = { kind: 'refuse'; why: 'denied' | 'changed' } | { kind: 'send'; request: LlmRequest; audit: Record<string, string | number> };

export class TriageStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #now: () => Date;
  readonly #channel: string;
  constructor(db: DatabaseSync, writer: Writer, now: () => Date, channel: string) {
    this.#db = db; this.#writer = writer; this.#now = now; this.#channel = channel;
  }

  claim(owner: Owner) {
    return this.#writer.run(owner, () => {
      const row = this.#db.prepare(`SELECT j.message_id, j.starts, m.origin, m.from_name FROM triage_jobs j JOIN messages m ON m.id = j.message_id
        WHERE j.state = 'pending' AND m.account_id = ? ORDER BY m.origin = 'live' DESC, m.id LIMIT 1`).get(owner.id);
      if (!row) return null;
      const messageId = Number(row['message_id']);
      this.#db.prepare("UPDATE triage_jobs SET state = 'running', starts = starts + 1 WHERE message_id = ?").run(messageId);
      const subject = loadSubject(this.#db, messageId)!;
      const attachmentNames = this.#db.prepare("SELECT coalesce(filename, '') AS name FROM attachments WHERE message_id = ? ORDER BY position").all(messageId).map((r) => String(r['name']));
      return {
        messageId, origin: row['origin'] as 'live' | 'backfill', unfinishedStarts: Number(row['starts']), subject,
        mail: {
          subject: subject.subject, fromName: row['from_name'] as string | null, fromAddress: subject.fromAddress, attachmentNames,
          bodyMain: subject.bodyMain, security: subject.security,
        },
      };
    });
  }

  release(owner: Owner, messageId: number, uncounted: boolean): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#db.prepare("UPDATE triage_jobs SET state = 'pending', starts = max(0, starts - ?) WHERE message_id = ? AND state = 'running'").run(uncounted ? 1 : 0, messageId);
    });
  }

  commit(owner: Owner, messageId: number, profileId: string | null, decide: (rules: StoredRule[]) => TriageDecision): Promise<void> {
    return this.#writer.run(owner, () => {
      const { version, rules } = loadRulebook(this.#db);
      const decision = decide(rules);
      const now = this.#now().getTime();
      this.#db.prepare(`INSERT OR REPLACE INTO triage_results (message_id, engine, category, severity, summary, reason, fallback_reason, rulebook_version, profile_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        messageId, decision.engine, decision.category, decision.severity, decision.summary, decision.reason, decision.fallbackReason, version, profileId, now,
      );
      this.#db.prepare("UPDATE triage_jobs SET state = 'done' WHERE message_id = ?").run(messageId);
      insertMessageNotification(this.#db, { messageId, channel: this.#channel, severity: decision.severity, muted: decision.mute, stormExempt: decision.stormExempt, now });
    });
  }

  egressState(accountId: string): EgressState {
    const row = this.#db.prepare('SELECT egress_policy, llm_profile_id FROM accounts WHERE id = ?').get(accountId);
    const profileId = (row?.['llm_profile_id'] ?? null) as string | null;
    return {
      policy: (row?.['egress_policy'] ?? 'local_only') as EgressPolicy, profile: profileId === null ? null : getProfile(this.#db, profileId),
      preferences: this.#db.prepare('SELECT text FROM preferences ORDER BY id').all().map((r) => String(r['text'])),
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
      writeAudit(this.#db, { at: now.getTime(), actor: 'daemon', event: 'llm.request', accountId: owner.id, detail: result.audit });
      return { kind: 'send', request: result.request };
    });
  }
}

/** Interrupted jobs start again. Call before any work: at the start for all accounts, later for one with a new generation. */
export function recoverJobs(db: DatabaseSync, accountId: string | null = null): void {
  db.prepare(`UPDATE triage_jobs SET state = 'pending' WHERE state = 'running'
    AND (?1 IS NULL OR (SELECT account_id FROM messages WHERE id = triage_jobs.message_id) = ?1)`).run(accountId);
}
