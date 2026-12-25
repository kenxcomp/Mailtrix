import { MailtrixError } from '../../domain/errors.ts';

/** The last row of a page: its sort time and id. */
export interface Position { at: number; id: number }

export function encodeCursor({ at, id }: Position): string {
  return Buffer.from(JSON.stringify([at, id])).toString('base64url');
}

export function decodeCursor(cursor: string): Position {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && value.every((part) => Number.isSafeInteger(part))) return { at: value[0] as number, id: value[1] as number };
  } catch { /* Reported below. */ }
  throw new MailtrixError('invalid_input', 'the cursor is not valid');
}

/** Rows were read with one more than `limit`, which tells whether another page exists. */
export function page<T>(rows: T[], limit: number, position: (row: T) => Position): { rows: T[]; next: string | null } {
  if (rows.length <= limit) return { rows, next: null };
  const kept = rows.slice(0, limit);
  return { rows: kept, next: encodeCursor(position(kept.at(-1)!)) };
}
