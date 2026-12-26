import type { DatabaseSync } from 'node:sqlite';

/**
 * Tells whether anything was stored since the last look: `data_version` counts the commits of other connections and
 * `total_changes()` the rows of this one. The first look says yes, and one that throws leaves the change for the next.
 */
export function watchChanges(db: DatabaseSync): () => boolean {
  const others = db.prepare('PRAGMA data_version');
  const own = db.prepare('SELECT total_changes() AS n');
  let last = '';
  return () => {
    const seen = `${String(others.get()!['data_version'])} ${String(own.get()!['n'])}`;
    if (seen === last) return false;
    last = seen;
    return true;
  };
}
