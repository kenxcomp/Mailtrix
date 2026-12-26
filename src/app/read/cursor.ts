import { MailtrixError } from '../../domain/errors.ts';

/** The last row of a page: its sort time and id. */
export interface Position<Id extends number | string = number> { at: number; id: Id }

function encodeCursor({ at, id }: Position<number | string>): string {
  return Buffer.from(JSON.stringify([at, id])).toString('base64url');
}

export function decodeCursor(cursor: string): Position { return decode(cursor, (id): id is number => Number.isSafeInteger(id)); }
/** For rows that have a UUID instead of a number. */
export function decodeUuidCursor(cursor: string): Position<string> { return decode(cursor, (id): id is string => typeof id === 'string' && UUID.test(id)); }

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function decode<Id extends number | string>(cursor: string, isId: (id: unknown) => id is Id): Position<Id> {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && Number.isSafeInteger(value[0]) && isId(value[1])) return { at: value[0] as number, id: value[1] };
  } catch { /* Reported below. */ }
  throw new MailtrixError('invalid_input', 'the cursor is not valid');
}

/** Rows were read with one more than `limit`, which tells whether another page exists. */
export function page<T>(rows: T[], limit: number, position: (row: T) => Position<number | string>): { rows: T[]; next: string | null } {
  if (rows.length <= limit) return { rows, next: null };
  const kept = rows.slice(0, limit);
  return { rows: kept, next: encodeCursor(position(kept.at(-1)!)) };
}
