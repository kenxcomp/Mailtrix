import { join } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { chatReads } from './chat-guard.ts';
import { BUSY_TIMEOUT_MS, openDatabase } from './database.ts';
import { MIGRATIONS } from './migrations/index.ts';
import { refuseNewer, schemaVersion } from './upgrade.ts';

/** What each table takes from this connection. `IS NOT` so that a null is refused too. */
const REFUSED: Record<string, string> = {
  drafts: `NEW.created_by IS NOT 'mcp' OR NEW.state NOT IN ('generating','ready') OR NEW.revision IS NOT 1 OR NEW.attachments_state NOT IN ('none','wanted')
    OR (NEW.kind IS NOT 'forward' AND NEW.attach_original IS NOT 'none') OR NEW.attachments_error IS NOT NULL OR NEW.attachments_attempts IS NOT 0
    OR NEW.via_chat IS NOT 0 OR NEW.typed_json IS NOT NULL OR NEW.has_mail IS NOT 0`,
  approval_requests: "NEW.actor IS NOT 'mcp'",
  audit_log: "NEW.actor IS NOT 'mcp' OR NEW.event NOT IN ('draft.created','approval.requested','request.refused')",
};
const { SQLITE_OK, SQLITE_DENY, SQLITE_SELECT, SQLITE_READ, SQLITE_RECURSIVE, SQLITE_FUNCTION, SQLITE_TRANSACTION, SQLITE_SAVEPOINT, SQLITE_INSERT } = constants;
const READING: ReadonlySet<number> = new Set([SQLITE_SELECT, SQLITE_READ, SQLITE_RECURSIVE, SQLITE_FUNCTION, SQLITE_TRANSACTION, SQLITE_SAVEPOINT]);

/**
 * The connection of `mcp --write-requests` (plan 3, section 5). It can read, and add rows marked `mcp` to `drafts`,
 * `approval_requests` and `audit_log`. SQLite refuses everything else. Never creates or upgrades a database: `schema_not_ready`.
 */
export function openRequestWriter(home: string): DatabaseSync {
  openDatabase(home, 'readonly').close();
  const location = pathToFileURL(join(home, HOME_FILES.database));
  // Does not create the file if it goes meanwhile.
  location.searchParams.set('mode', 'rw');
  const db = new DatabaseSync(location, { timeout: BUSY_TIMEOUT_MS });
  try {
    refuseNewer(schemaVersion(db), MIGRATIONS.at(-1)!.version);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    for (const [table, refused] of Object.entries(REFUSED)) {
      db.exec(`CREATE TEMP TRIGGER mcp_${table} BEFORE INSERT ON main.${table} WHEN ${refused} BEGIN SELECT RAISE(ABORT, 'this connection only makes requests'); END`);
    }
    // Last, because it refuses all of the above from now on, also taking the triggers away again.
    const ofChat = chatReads();
    db.setAuthorizer((action, table, _column, database, trigger) => {
      const refused = ofChat(action, table, trigger);
      if (refused !== null) return refused;
      if (READING.has(action)) return SQLITE_OK;
      return action === SQLITE_INSERT && database === 'main' && table !== null && Object.hasOwn(REFUSED, table) ? SQLITE_OK : SQLITE_DENY;
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
