import { notImplemented } from '../domain/errors.ts';

export interface ProcessLock { release(): void }
/** Exclusive lock held through an open SQLite transaction on `<home>/<file>`. Null when another holder exists. */
export function tryLock(_home: string, _file: string): ProcessLock | null { return notImplemented('tryLock'); }
