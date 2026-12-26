import { chmodSync, closeSync, existsSync, fchmodSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { sweepBackup } from './backup.ts';
import { MIGRATIONS, type Migration } from './migrations/index.ts';
import { isBusy } from './transaction.ts';
import { migrate, refuseNewer, schemaVersion, type OpenOptions } from './upgrade.ts';

export type { OpenOptions, UpgradeCheckpoint } from './upgrade.ts';

export const BUSY_TIMEOUT_MS = 2000;
const WAL_ATTEMPTS = 40;
const WAL_WAIT_MS = 50;

/**
 * `readwrite` creates the file (0600), sets the pragmas of plan section 5 and migrates. An upgrade follows plan 2, section 5.
 * `readonly` never writes: `schema_not_ready` if missing or older, `schema_too_new` if newer.
 */
export function openDatabase(home: string, mode: 'readwrite' | 'readonly', migrations: readonly Migration[] = MIGRATIONS, options: OpenOptions = {}): DatabaseSync {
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
    migrate(db, home, migrations, options);
    for (const suffix of ['-wal', '-shm']) if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
    sweepBackup(db, home, options.now?.());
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
  return connectReadOnly(path, MIGRATIONS.at(-1)?.version ?? 0, !existsSync(`${path}-wal`));
}

/** The version is read without a trace first: a database that this process cannot use gets no new files next to it. */
function openReadOnly(path: string, supported: number): DatabaseSync {
  if (!existsSync(`${path}-wal`)) connectReadOnly(path, supported, true).close();
  return connectReadOnly(path, supported, false);
}

function connectReadOnly(path: string, supported: number, immutable: boolean): DatabaseSync {
  const notReady = (reason = 'is not set up yet; add an account or start the daemon first') => new MailtrixError('schema_not_ready', `the Mailtrix database ${reason}`);
  if (!existsSync(path) || statSync(path).size === 0) throw notReady();
  const location = pathToFileURL(path);
  if (immutable) location.searchParams.set('immutable', '1');
  const db = new DatabaseSync(location, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    const version = schemaVersion(db);
    refuseNewer(version, supported);
    if (version < supported) throw version === 0 ? notReady() : notReady('needs an upgrade; restart the daemon or run any mailtrix command that changes something');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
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
