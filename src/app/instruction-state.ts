import type { DatabaseSync } from 'node:sqlite';
import type { InstructionProblem } from '../domain/contracts/hub-names.ts';
import { discardTemporary, putInPlace, readInstructionFile, writeTemporary } from '../instructions/file.ts';
import { digestOf } from '../instructions/source.ts';
import { INSTRUCTIONS_TEMPLATE } from '../instructions/template.ts';
import type { AuditActor } from '../storage/audit.ts';
import { addRevision, newestRevision, type StoredRevision } from '../storage/instructions.ts';
import { immediateBlocking } from '../storage/transaction.ts';

export interface InForce {
  text: string; sha256: string;
  /** Why the file is not used, so that the text is that of the newest revision. */
  problem: InstructionProblem | null;
  /** Null for a hand edit that is not in the history yet. */
  revision: StoredRevision | null;
}

/** The file is the live copy. What the history holds counts while the file cannot be used. */
export function instructionsInForce(db: DatabaseSync, home: string): InForce {
  const file = readInstructionFile(home);
  const newest = newestRevision(db);
  if ('problem' in file) return { text: newest?.content ?? '', sha256: newest?.sha256 ?? digestOf(''), problem: file.problem, revision: newest };
  const sha256 = digestOf(file.text);
  return { text: file.text, sha256, problem: null, revision: newest?.sha256 === sha256 ? newest : null };
}

const isUnrecorded = (state: InForce): boolean => state.problem === null && state.revision === null;

/** Call it with the write lock: a command holds it between its rename and its commit. */
export function recordHandEdit(db: DatabaseSync, home: string, actor: AuditActor, now: number): InForce {
  const state = instructionsInForce(db, home);
  return isUnrecorded(state) ? { ...state, revision: addRevision(db, { text: state.text, origin: 'external', actor, now }) } : state;
}

/** Without the lock, for a look at each tick. */
export const hasHandEdit = (db: DatabaseSync, home: string): boolean => isUnrecorded(instructionsInForce(db, home));

/** Writes the template into a home that has neither a file nor a history. A file is never overwritten. */
export function ensureInstructions(db: DatabaseSync, home: string, actor: AuditActor, now: () => number): void {
  const isNew = () => { const { problem, revision } = instructionsInForce(db, home); return problem === 'missing' && revision === null; };
  if (!isNew()) return;
  const temporary = writeTemporary(home, INSTRUCTIONS_TEMPLATE);
  try {
    immediateBlocking(db, () => {
      if (!isNew()) return;
      addRevision(db, { text: INSTRUCTIONS_TEMPLATE, origin: 'default', actor, now: now() });
      putInPlace(home, temporary);
    });
  } finally {
    discardTemporary(temporary);
  }
}
