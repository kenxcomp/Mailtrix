import type { DatabaseSync } from 'node:sqlite';
import { notImplemented } from '../domain/errors.ts';

/**
 * The connection of `mcp --write-requests` (plan 3, section 5). It can read, and add rows marked `mcp` to `drafts`,
 * `approval_requests` and `audit_log`. SQLite refuses everything else. Never creates or upgrades a database: `schema_not_ready`.
 */
export function openRequestWriter(_home: string): DatabaseSync {
  return notImplemented('the connection for requests');
}
