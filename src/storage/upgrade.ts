import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { hasBackup, writeBackup } from './backup.ts';
import { tryLock, type ProcessLock } from './lock.ts';
import type { Migration } from './migrations/index.ts';
import { immediateBlocking } from './transaction.ts';

const POLL_MS = 50;

/**
 * Points of an upgrade where a test may simulate a crash or let another process act, in this order. The callback runs
 * synchronously. `upgrade.locked`: both locks are held. `upgrade.backup_written`: the backup has its final name.
 */
export type UpgradeCheckpoint = 'upgrade.locked' | 'upgrade.backup_written' | 'upgrade.before_commit' | 'upgrade.committed';

export interface OpenOptions {
  /** The caller holds the daemon lock of this home, so an upgrade does not take it. */
  holdsDaemonLock?: boolean;
  /** How long an upgrade waits for the daemon lock. Defaults to `LIMITS.upgradeLockWaitMs`. */
  lockWaitMs?: number;
  /** Decides whether the backup is old enough to go: its age is this minus the modification time of the file. */
  now?: () => Date;
  checkpoint?: (name: UpgradeCheckpoint) => void;
}

export function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.['user_version'] ?? 0);
}

export function refuseNewer(version: number, supported: number): void {
  if (version > supported) throw new MailtrixError('schema_too_new', `the database has schema version ${version}, this Mailtrix supports ${supported}`);
}

/** Brings the database to the newest version in one transaction. One that already has data is upgraded under both locks. */
export function migrate(db: DatabaseSync, home: string, migrations: readonly Migration[], options: OpenOptions): void {
  const supported = migrations.at(-1)?.version ?? 0;
  const version = schemaVersion(db);
  refuseNewer(version, supported);
  if (version === supported) return;
  if (version === 0) { apply(db, migrations, supported, null); return; }
  const reach = (name: UpgradeCheckpoint) => options.checkpoint?.(name);
  if (options.holdsDaemonLock) { apply(db, migrations, supported, { home, reach }); return; }
  const lock = waitForDaemonLock(db, home, supported, options.lockWaitMs ?? LIMITS.upgradeLockWaitMs);
  if (lock === null) return;
  try { apply(db, migrations, supported, { home, reach }); } finally { lock.release(); }
}

/** Null when another process finished the upgrade meanwhile. Blocks, because opening a database is synchronous. */
function waitForDaemonLock(db: DatabaseSync, home: string, supported: number, waitMs: number): ProcessLock | null {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const lock = tryLock(home, HOME_FILES.daemonLock);
    if (lock) return lock;
    if (schemaVersion(db) >= supported) return null;
    if (performance.now() >= deadline) {
      throw new MailtrixError('daemon_running', 'the database needs an upgrade, but a Mailtrix daemon or sync of the previous version is running; restart the daemon');
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
  }
}

function apply(db: DatabaseSync, migrations: readonly Migration[], supported: number, upgrade: { home: string; reach: (name: UpgradeCheckpoint) => void } | null): void {
  // Inside a transaction this pragma does nothing. With foreign keys on, the DROP of a rebuild would cascade.
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    const applied = immediateBlocking(db, () => {
      // Another process may have migrated while this one waited for the lock.
      const version = schemaVersion(db);
      refuseNewer(version, supported);
      const pending = migrations.filter((migration) => migration.version > version);
      if (pending.length === 0) return false;
      upgrade?.reach('upgrade.locked');
      if (upgrade && hasBackup(version)) {
        attempt(() => writeBackup(upgrade.home, version), 'the backup before the database upgrade failed; nothing was changed');
        upgrade.reach('upgrade.backup_written');
      }
      const seen: { migration: Migration; before: string }[] = [];
      for (const migration of pending) {
        attempt(() => {
          if (migration.check) seen.push({ migration, before: migration.check(db) });
          run(db, migration);
        }, `database migration ${migration.version} failed and was rolled back`);
      }
      // After the last one, because a later migration could undo what an earlier one kept.
      for (const { migration, before } of seen) {
        attempt(() => { if (migration.check!(db) !== before) throw new Error('changed'); }, `the check of database migration ${migration.version} failed; everything was rolled back`);
      }
      upgrade?.reach('upgrade.before_commit');
      return true;
    });
    if (applied) upgrade?.reach('upgrade.committed');
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

function run(db: DatabaseSync, migration: Migration): void {
  db.exec(migration.sql);
  if (migration.rebuildsTables && db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('dangling references');
  db.exec(`PRAGMA user_version=${migration.version}`);
}

/** The library error is dropped: it can carry paths and stored values. */
function attempt(step: () => void, message: string): void {
  try { step(); } catch { throw new MailtrixError('schema_not_ready', message); }
}
