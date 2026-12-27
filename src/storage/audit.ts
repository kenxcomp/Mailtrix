import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { chainInput, type AuditColumns } from '../domain/contracts/canonical.ts';
import type { AuditEvent } from '../domain/contracts/enums.ts';

export type AuditActor = 'daemon' | 'cli' | 'mcp' | 'chat';
export type AuditDetail = Record<string, string | number | boolean | null>;
export interface AuditEntry {
  at: number;
  actor: AuditActor;
  event: AuditEvent;
  accountId?: string | null;
  messageId?: number | null;
  approvalId?: string | null;
  /** One of the outcomes of plan 3, section 8. */
  outcome?: string | null;
  /** Ids, codes, counts and hashes only. Never secrets, addresses or mail content. */
  detail?: AuditDetail;
}

const COLUMNS = 'id, at, actor, event, account_id, message_id, approval_id, outcome, detail_json, hash';
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Call inside the transaction of the change it records, which must hold the write lock: the hash covers every row since
 * the last one that has a hash, also those of a process of the previous version, which writes none.
 */
export function writeAudit(db: DatabaseSync, entry: AuditEntry): number {
  const last = db.prepare('SELECT id, hash FROM audit_log WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1').get();
  const uncovered = db.prepare(`SELECT ${COLUMNS} FROM audit_log WHERE id > ? ORDER BY id`).all(last?.['id'] ?? 0).map(toColumns);
  const newest = uncovered.at(-1)?.id ?? Number(last?.['id'] ?? 0);
  const row: AuditColumns = {
    id: newest + 1, at: entry.at, actor: entry.actor, event: entry.event, account_id: entry.accountId ?? null, message_id: entry.messageId ?? null,
    approval_id: entry.approvalId ?? null, outcome: entry.outcome ?? null, detail_json: JSON.stringify(entry.detail ?? {}),
  };
  const hash = sha256(chainInput((last?.['hash'] ?? null) as string | null, [...uncovered, row]));
  db.prepare(`INSERT INTO audit_log (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.at, row.actor, row.event, row.account_id, row.message_id, row.approval_id, row.outcome, row.detail_json, hash);
  return row.id;
}

function toColumns(row: Record<string, SQLOutputValue>): AuditColumns {
  return {
    id: Number(row['id']), at: Number(row['at']), actor: String(row['actor']), event: String(row['event']), account_id: row['account_id'] as string | null,
    message_id: row['message_id'] as number | null, approval_id: row['approval_id'] as string | null, outcome: row['outcome'] as string | null, detail_json: String(row['detail_json']),
  };
}

export interface ChainState { coveredThrough: number | null; uncovered: number; brokenAt: number | null }

/** Reads the log from the start. Call it in one read transaction. */
export function verifyChain(db: DatabaseSync): ChainState {
  const state: ChainState = { coveredThrough: null, uncovered: 0, brokenAt: null };
  let previous: string | null = null;
  let waiting: AuditColumns[] = [];
  for (const raw of db.prepare(`SELECT ${COLUMNS} FROM audit_log ORDER BY id`).iterate()) {
    waiting.push(toColumns(raw));
    const hash = raw['hash'] as string | null;
    if (hash === null) continue;
    const row = waiting.at(-1)!;
    if (state.brokenAt === null && sha256(chainInput(previous, waiting)) !== hash) state.brokenAt = row.id;
    state.coveredThrough = row.id;
    previous = hash;
    waiting = [];
  }
  state.uncovered = waiting.length;
  return state;
}

export interface AuditRow extends AuditColumns { detail: AuditDetail }

/** Newest first. `before` is the id of the last row of the page before. */
export function listAudit(db: DatabaseSync, { accountId, before, limit }: { accountId?: string; before?: number; limit: number }): AuditRow[] {
  return db.prepare(`SELECT ${COLUMNS} FROM audit_log WHERE (?1 IS NULL OR account_id = ?1) AND (?2 IS NULL OR id < ?2) ORDER BY id DESC LIMIT ?3`)
    .all(accountId ?? null, before ?? null, limit).map(toColumns).map((row) => ({ ...row, detail: JSON.parse(row.detail_json) as AuditDetail }));
}
