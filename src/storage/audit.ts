import type { DatabaseSync } from 'node:sqlite';
import type { AuditEvent } from '../domain/contracts/enums.ts';

export interface AuditEntry {
  at: number;
  actor: 'daemon' | 'cli';
  event: AuditEvent;
  accountId?: string | null;
  /** Ids, codes and counts only. Never secrets, addresses or mail content. */
  detail?: Record<string, string | number | boolean | null>;
}

/** Call inside the transaction of the change it records. */
export function writeAudit(db: DatabaseSync, entry: AuditEntry): void {
  db.prepare('INSERT INTO audit_log (at, actor, event, account_id, detail_json) VALUES (?, ?, ?, ?, ?)')
    .run(entry.at, entry.actor, entry.event, entry.accountId ?? null, JSON.stringify(entry.detail ?? {}));
}
