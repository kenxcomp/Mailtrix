import { up as init } from './0001_init.ts';
import { up as oauthChannelsDigest } from './0002_oauth_channels_digest.ts';

export interface Migration {
  version: number;
  sql: string;
  /** Drops tables that others refer to: runs with foreign keys off and is checked with `foreign_key_check` before the commit. */
  rebuildsTables?: boolean;
}
/** Ordered, contiguous from 1. Never edit a released migration. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: init },
  { version: 2, sql: oauthChannelsDigest, rebuildsTables: true },
];
export const SCHEMA_VERSION = MIGRATIONS.length;
