import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { LIMITS } from '../domain/contracts/limits.ts';
import { HOME_FILES } from '../domain/contracts/settings.ts';

/** By the schema version that the backup holds. All can exist, and everything here treats them alike. */
const FILES = { 1: HOME_FILES.upgradeBackup, 2: HOME_FILES.upgradeBackupV2, 3: HOME_FILES.upgradeBackupV3, 4: HOME_FILES.upgradeBackupV4 } as const;
export type BackupVersion = keyof typeof FILES;
export const hasBackup = (version: number): version is BackupVersion => version in FILES;
const pathOf = (home: string, version: BackupVersion) => join(home, FILES[version]);
const existing = (home: string) => Object.values(FILES).map((name) => join(home, name)).filter((path) => existsSync(path));

/**
 * Copies the last committed state. The caller holds the daemon lock and SQLite's write lock, so nothing can be committed
 * between this copy and the upgrade. A copy that is cut off keeps its temporary name, and the next upgrade replaces it.
 */
export function writeBackup(home: string, version: BackupVersion): void {
  const temporary = `${pathOf(home, version)}.tmp`;
  rmSync(temporary, { force: true });
  // VACUUM INTO accepts an empty file and keeps its mode.
  closeSync(openSync(temporary, 'wx', 0o600));
  const source = new DatabaseSync(join(home, HOME_FILES.database), { readOnly: true });
  try { source.prepare('VACUUM INTO ?').run(temporary); } finally { source.close(); }
  sync(temporary);
  renameSync(temporary, pathOf(home, version));
  sync(home);
}

function sync(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Every backup of this home and when it was written. */
export function listBackups(home: string): { version: BackupVersion; written: Date }[] {
  return ([1, 2, 3, 4] as const).flatMap((version) => {
    const written = statSync(pathOf(home, version), { throwIfNoEntry: false })?.mtime;
    return written ? [{ version, written }] : [];
  });
}

/** Null if the backup cannot be read. It then counts as holding every account: privacy goes before a damaged copy. */
function contents(path: string): { accounts: string[]; lastAudit: number } | null {
  const location = pathToFileURL(path);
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

/** Deletes each backup that holds mail of the account. For the moment before the account itself goes. */
export function deleteBackupOf(home: string, accountId: string): boolean {
  const holding = existing(home).filter((path) => contents(path)?.accounts.includes(accountId) !== false);
  for (const path of holding) rmSync(path, { force: true });
  return holding.length > 0;
}

/**
 * Deletes each backup that is too old, or that holds an account removed since. A command of the previous version that was
 * already running during the upgrade can remove an account without knowing the backup. The audit log tells, also if the
 * id is in use again.
 */
export function sweepBackup(db: DatabaseSync, home: string, now?: Date): void {
  for (const path of existing(home)) {
    const written = statSync(path, { throwIfNoEntry: false })?.mtime;
    const expired = written !== undefined && now !== undefined && now.getTime() - written.getTime() >= LIMITS.backupKeepMs;
    if (expired || removedSince(db, contents(path))) rmSync(path, { force: true });
  }
}

function removedSince(db: DatabaseSync, backup: ReturnType<typeof contents>): boolean {
  return db.prepare("SELECT account_id FROM audit_log WHERE event = 'account.removed' AND id > ?").all(backup?.lastAudit ?? 0)
    .some((row) => backup === null || backup.accounts.includes(String(row['account_id'])));
}
