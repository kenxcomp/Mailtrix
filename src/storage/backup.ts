import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { LIMITS } from '../domain/contracts/limits.ts';
import { HOME_FILES } from '../domain/contracts/settings.ts';

const pathOf = (home: string) => join(home, HOME_FILES.upgradeBackup);

/**
 * Copies the last committed state. The caller holds the daemon lock and SQLite's write lock, so nothing can be committed
 * between this copy and the upgrade. A copy that is cut off keeps its temporary name, and the next upgrade replaces it.
 */
export function writeBackup(home: string): void {
  const temporary = `${pathOf(home)}.tmp`;
  rmSync(temporary, { force: true });
  // VACUUM INTO accepts an empty file and keeps its mode.
  closeSync(openSync(temporary, 'wx', 0o600));
  const source = new DatabaseSync(join(home, HOME_FILES.database), { readOnly: true });
  try { source.prepare('VACUUM INTO ?').run(temporary); } finally { source.close(); }
  sync(temporary);
  renameSync(temporary, pathOf(home));
  sync(home);
}

function sync(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** When the backup was written, or null without one. */
export function backupDate(home: string): Date | null {
  return statSync(pathOf(home), { throwIfNoEntry: false })?.mtime ?? null;
}

/** Null if the backup cannot be read. It then counts as holding every account: privacy goes before a damaged copy. */
function contents(home: string): { accounts: string[]; lastAudit: number } | null {
  const location = pathToFileURL(pathOf(home));
  // Leaves no WAL file next to the backup, also after someone opened it.
  location.searchParams.set('immutable', '1');
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(location, { readOnly: true });
    return {
      accounts: db.prepare('SELECT id FROM accounts').all().map((row) => String(row['id'])),
      lastAudit: Number(db.prepare('SELECT coalesce(max(id), 0) AS id FROM audit_log').get()!['id']),
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Deletes the backup if it holds mail of the account. For the moment before the account itself goes. */
export function deleteBackupOf(home: string, accountId: string): boolean {
  if (!existsSync(pathOf(home))) return false;
  if (contents(home)?.accounts.includes(accountId) === false) return false;
  rmSync(pathOf(home), { force: true });
  return true;
}

/**
 * Deletes a backup that is too old, or that holds an account removed since. A Phase 1 command that was already running
 * during the upgrade can remove an account without knowing the backup. The audit log tells, also if the id is in use again.
 */
export function sweepBackup(db: DatabaseSync, home: string, now?: Date): void {
  const written = backupDate(home);
  if (written === null) return;
  const expired = now !== undefined && now.getTime() - written.getTime() >= LIMITS.backupKeepMs;
  if (expired || removedSince(db, contents(home))) rmSync(pathOf(home), { force: true });
}

function removedSince(db: DatabaseSync, backup: ReturnType<typeof contents>): boolean {
  return db.prepare("SELECT account_id FROM audit_log WHERE event = 'account.removed' AND id > ?").all(backup?.lastAudit ?? 0)
    .some((row) => backup === null || backup.accounts.includes(String(row['account_id'])));
}
