import type { DatabaseSync } from 'node:sqlite';
import { up as init } from './0001_init.ts';
import { up as oauthChannelsDigest } from './0002_oauth_channels_digest.ts';
import { up as writesApprovalsKenotex } from './0003_writes_approvals_kenotex.ts';
import { up as instructionsSchedulesAttachments } from './0004_instructions_schedules_attachments.ts';
import { check as chainAndPages, up as chatBots } from './0005_chat_bots.ts';

export interface Migration {
  version: number;
  sql: string;
  /** Drops tables that others refer to: runs with foreign keys off and is checked with `foreign_key_check` before the commit. */
  rebuildsTables?: boolean;
  /**
   * Called directly before this migration and once more after the last one, before the commit. If it throws, or says
   * something else than before, everything is rolled back.
   */
  check?: (db: DatabaseSync) => string;
}
/** Ordered, contiguous from 1. Never edit a released migration. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: init },
  { version: 2, sql: oauthChannelsDigest, rebuildsTables: true },
  { version: 3, sql: writesApprovalsKenotex, rebuildsTables: true },
  { version: 4, sql: instructionsSchedulesAttachments },
  { version: 5, sql: chatBots, rebuildsTables: true, check: chainAndPages },
];
export const SCHEMA_VERSION = MIGRATIONS.length;
