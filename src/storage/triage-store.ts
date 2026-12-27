import type { DatabaseSync } from 'node:sqlite';
import type { Category } from '../domain/contracts/enums.ts';
import type { TriageDecision } from '../domain/types.ts';
import { insertMessageNotifications } from './notification-store.ts';
import { loadRulebook, type StoredRule } from './rulebook.ts';
import { loadSubject } from './subjects.ts';
import type { Owner, Writer } from './writer.ts';

/** What new mail sets off besides its notification, in the transaction of its triage result. True if an alert will follow instead of the notification. */
type ActOnMail = (messageId: number, rules: StoredRule[], now: number) => boolean;

export class TriageStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #now: () => Date;
  readonly #act: ActOnMail;
  constructor(db: DatabaseSync, writer: Writer, now: () => Date, act: ActOnMail) {
    this.#db = db; this.#writer = writer; this.#now = now; this.#act = act;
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

  commit(owner: Owner, messageId: number, profileId: string | null, decide: (rules: StoredRule[]) => TriageDecision & { hidden: boolean }): Promise<void> {
    return this.#writer.run(owner, () => {
      const { version, rules } = loadRulebook(this.#db);
      const decision = decide(rules);
      const now = this.#now().getTime();
      // The user's own category stays: a new answer of the model is no word of the user.
      this.#db.prepare(`INSERT OR REPLACE INTO triage_results (message_id, engine, category, severity, summary, reason, fallback_reason, rulebook_version, profile_id, notify_suppressed, created_at, user_category)
        VALUES (?1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT user_category FROM triage_results WHERE message_id = ?1))`).run(
        messageId, decision.engine, decision.category, decision.severity, decision.summary, decision.reason, decision.fallbackReason, version, profileId, decision.hidden ? 1 : 0, now,
      );
      this.#db.prepare("UPDATE triage_jobs SET state = 'done' WHERE message_id = ?").run(messageId);
      const isLive = this.#db.prepare("SELECT 1 FROM messages WHERE id = ? AND origin = 'live'").get(messageId) !== undefined;
      if (isLive && this.#act(messageId, rules, now)) return;
      insertMessageNotifications(this.#db, { messageId, severity: decision.severity, suppressed: decision.mute ? 'muted' : decision.hidden ? 'instructions' : null, stormExempt: decision.stormExempt, now });
    });
  }
}

/** Null: back to what the model or a rule said. Severity, alerts and summary stay. False without a triage result. */
export function setUserCategory(db: DatabaseSync, messageId: number, category: Category | null): boolean {
  return db.prepare('UPDATE triage_results SET user_category = ? WHERE message_id = ?').run(category, messageId).changes > 0;
}

/** Interrupted jobs start again. Call before any work: at the start for all accounts, later for one with a new generation. */
export function recoverJobs(db: DatabaseSync, accountId: string | null = null): void {
  db.prepare(`UPDATE triage_jobs SET state = 'pending' WHERE state = 'running'
    AND (?1 IS NULL OR (SELECT account_id FROM messages WHERE id = triage_jobs.message_id) = ?1)`).run(accountId);
}

/** Whether new mail of the account still waits for its result. */
export function hasNewJobs(db: DatabaseSync, accountId: string): boolean {
  return db.prepare("SELECT 1 FROM triage_jobs j JOIN messages m ON m.id = j.message_id WHERE j.state <> 'done' AND m.account_id = ? AND m.origin = 'live' LIMIT 1").get(accountId) !== undefined;
}
