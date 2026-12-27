import type { DatabaseSync } from 'node:sqlite';

/** The highest `messages.id` that the schedule has dealt with for the account, or null before its first report. */
export function readCoverage(db: DatabaseSync, scheduleId: string, accountId: string): number | null {
  const row = db.prepare('SELECT upto_message_id FROM schedule_coverage WHERE schedule_id = ? AND account_id = ?').get(scheduleId, accountId);
  return row ? Number(row['upto_message_id']) : null;
}

/** For each account with a section in the run. Call in the transaction that ends it. Only forward. */
export function moveCoverage(db: DatabaseSync, scheduleId: string, runId: number): void {
  // The table refuses an insert that meets a row, so ON CONFLICT is not possible.
  db.prepare(`UPDATE schedule_coverage AS c SET upto_message_id = max(c.upto_message_id, s.upto_message_id) FROM schedule_sections s WHERE c.schedule_id = ? AND s.run_id = ? AND s.account_id = c.account_id`).run(scheduleId, runId);
  db.prepare(`INSERT INTO schedule_coverage (schedule_id, account_id, upto_message_id) SELECT ?1, s.account_id, s.upto_message_id FROM schedule_sections s
    WHERE s.run_id = ?2 AND NOT EXISTS (SELECT 1 FROM schedule_coverage c WHERE c.schedule_id = ?1 AND c.account_id = s.account_id)`).run(scheduleId, runId);
}
