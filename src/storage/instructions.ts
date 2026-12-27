import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { InstructionOrigin } from '../domain/contracts/hub-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { digestOf } from '../instructions/source.ts';
import { writeAudit, type AuditActor } from './audit.ts';
import { bumpRulebook } from './rulebook.ts';

export interface StoredRevision { id: number; sha256: string; content: string; bytes: number; origin: InstructionOrigin; restoredFrom: number | null; createdAt: number }

const toRevision = (row: Record<string, SQLOutputValue>): StoredRevision => ({
  id: Number(row['id']), sha256: String(row['sha256']), content: String(row['content']), bytes: Number(row['bytes']), origin: row['via_chat'] === 1 ? 'chat' : row['origin'] as InstructionOrigin,
  restoredFrom: row['restored_from'] as number | null, createdAt: Number(row['created_at']),
});

/** Newest first. */
export const listRevisions = (db: DatabaseSync): StoredRevision[] => db.prepare('SELECT * FROM instruction_revisions ORDER BY id DESC').all().map(toRevision);

export function getRevision(db: DatabaseSync, id: number): StoredRevision | null {
  const row = db.prepare('SELECT * FROM instruction_revisions WHERE id = ?').get(id);
  return row ? toRevision(row) : null;
}

export function newestRevision(db: DatabaseSync): StoredRevision | null {
  const row = db.prepare('SELECT * FROM instruction_revisions ORDER BY id DESC LIMIT 1').get();
  return row ? toRevision(row) : null;
}

/** Adds to the history. Call in the transaction that also puts the file in place, or that found it changed. */
export function addRevision(db: DatabaseSync, entry: { text: string; origin: InstructionOrigin; restoredFrom?: number; actor: AuditActor; now: number }): StoredRevision {
  const { text, origin, actor, now } = entry;
  const sha256 = digestOf(text);
  const id = Number(db.prepare('INSERT INTO instruction_revisions (sha256, content, bytes, origin, restored_from, via_chat, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(sha256, text, Buffer.byteLength(text), origin === 'chat' ? 'cli' : origin, entry.restoredFrom ?? null, origin === 'chat' ? 1 : 0, now).lastInsertRowid);
  db.prepare('DELETE FROM instruction_revisions WHERE id <= (SELECT id FROM instruction_revisions ORDER BY id DESC LIMIT 1 OFFSET ?)').run(LIMITS.instructionRevisionsKept);
  // The template is no change: it says nothing to a model, and nobody asked for it.
  if (origin === 'default') return getRevision(db, id)!;
  bumpRulebook(db);
  writeAudit(db, { at: now, actor, event: 'instructions.changed', detail: { revision: id, origin, bytes: Buffer.byteLength(text), sha256 } });
  return getRevision(db, id)!;
}
