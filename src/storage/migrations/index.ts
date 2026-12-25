import { up as init } from './0001_init.ts';

export interface Migration { version: number; sql: string }
/** Ordered, contiguous from 1. Never edit a released migration. */
export const MIGRATIONS: readonly Migration[] = [{ version: 1, sql: init }];
export const SCHEMA_VERSION = MIGRATIONS.length;
