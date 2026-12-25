import type { DatabaseSync } from 'node:sqlite';
import { notImplemented } from '../domain/errors.ts';
import { MIGRATIONS, type Migration } from './migrations/index.ts';

/**
 * `readwrite` creates the file (0600), sets the pragmas of plan section 5 and migrates.
 * `readonly` never writes: `schema_not_ready` if missing or older, `schema_too_new` if newer.
 */
export function openDatabase(_home: string, _mode: 'readwrite' | 'readonly', _migrations: readonly Migration[] = MIGRATIONS): DatabaseSync {
  return notImplemented('openDatabase');
}
