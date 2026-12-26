import type { DatabaseSync } from 'node:sqlite';
import { SEVERITIES, type Severity } from '../domain/contracts/enums.ts';
import { IS_FLAGGED } from './visibility.ts';

/** What rules may ask about the conversation of a message. */
export interface ThreadFacts {
  /** The highest stored severity of the earlier messages, or null. */
  severity: Severity | null;
  flagged: boolean;
}

/** `earlier` means a lower receive time, then a lower id. */
export function threadFacts(db: DatabaseSync, message: { id: number; threadId: number; receivedAt: number }): ThreadFacts {
  const found = db.prepare(`SELECT DISTINCT r.severity FROM messages m JOIN triage_results r ON r.message_id = m.id
    WHERE m.thread_id = ? AND (m.received_at, m.id) < (?, ?)`).all(message.threadId, message.receivedAt, message.id).map((r) => String(r['severity']));
  return {
    severity: SEVERITIES.findLast((severity) => found.includes(severity)) ?? null,
    flagged: db.prepare(`SELECT 1 FROM messages m WHERE m.thread_id = ? AND ${IS_FLAGGED} LIMIT 1`).get(message.threadId) !== undefined,
  };
}
