import { chmodSync, closeSync, existsSync, fchmodSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { MIGRATIONS, type Migration } from './migrations/index.ts';
import { immediate, isBusy } from './transaction.ts';

const BUSY_TIMEOUT_MS = 2000;
const WAL_ATTEMPTS = 40;
const WAL_WAIT_MS = 50;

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

/**
 * `readwrite` creates the file (0600), sets the pragmas of plan section 5 and migrates.
 * `readonly` never writes: `schema_not_ready` if missing or older, `schema_too_new` if newer.
 */
export function openDatabase(home: string, mode: 'readwrite' | 'readonly', migrations: readonly Migration[] = MIGRATIONS, _options: OpenOptions = {}): DatabaseSync {
  const path = join(home, HOME_FILES.database);
  const supported = migrations.at(-1)?.version ?? 0;
  if (mode === 'readonly') return openReadOnly(path, supported);
  // Checked through a read-only connection, so a newer database is not touched at all.
  if (existsSync(path) && statSync(path).size > 0) {
    const probe = new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try { refuseNewer(schemaVersion(probe), supported); } finally { probe.close(); }
  }
  // Created before SQLite opens it: the WAL and SHM files inherit the mode of the database file.
  const fd = openSync(path, 'a', 0o600);
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  const db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  try {
    enableWal(db);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    migrate(db, migrations, supported);
    for (const suffix of ['-wal', '-shm']) if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * For one short look that leaves no trace. A read-only connection to a WAL database creates the WAL and
 * SHM files when they are missing, so without a WAL file the database is read as an immutable file.
 */
export function inspectDatabase(home: string): DatabaseSync {
  const path = join(home, HOME_FILES.database);
  return openReadOnly(path, MIGRATIONS.at(-1)?.version ?? 0, !existsSync(`${path}-wal`));
}

function openReadOnly(path: string, supported: number, immutable = false): DatabaseSync {
  const notReady = () => new MailtrixError('schema_not_ready', 'the Mailtrix database is not set up yet; add an account or start the daemon first');
  if (!existsSync(path) || statSync(path).size === 0) throw notReady();
  const location = pathToFileURL(path);
  if (immutable) location.searchParams.set('immutable', '1');
  const db = new DatabaseSync(location, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    const version = schemaVersion(db);
    refuseNewer(version, supported);
    if (version < supported) throw notReady();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.['user_version'] ?? 0);
}

function refuseNewer(version: number, supported: number): void {
  if (version > supported) throw new MailtrixError('schema_too_new', `the database has schema version ${version}, this Mailtrix supports ${supported}`);
}

/** Switching to WAL needs an exclusive lock and can report BUSY without waiting for `busy_timeout`. */
function enableWal(db: DatabaseSync): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      db.exec('PRAGMA journal_mode=WAL');
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= WAL_ATTEMPTS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_WAIT_MS);
    }
  }
}

function migrate(db: DatabaseSync, migrations: readonly Migration[], supported: number): void {
  for (const migration of migrations) {
    if (schemaVersion(db) >= migration.version) continue;
    try {
      immediate(db, () => {
        // Another process may have migrated while this one waited for the lock.
        const version = schemaVersion(db);
        refuseNewer(version, supported);
        if (version >= migration.version) return;
        db.exec(migration.sql);
        db.exec(`PRAGMA user_version=${migration.version}`);
      });
    } catch (error) {
      if (error instanceof MailtrixError) throw error;
      throw new MailtrixError('schema_not_ready', `database migration ${migration.version} failed and was rolled back`);
    }
  }
}
