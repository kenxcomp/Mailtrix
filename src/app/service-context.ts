import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import type { EngineTimings } from '../domain/types.ts';
import type { Clock, CredentialStore, HttpTransport, LocalZone } from '../domain/ports.ts';
import type { Redactor } from '../credentials/redactor.ts';
import type { GmailPacers } from '../providers/gmail/pacing.ts';
import type { CredentialLifecycle } from './credential-lifecycle.ts';
import type { ServiceCheckpoint } from './services.ts';
import type { TokenSource } from './token-source.ts';

export interface ServiceContext {
  home: string; db: DatabaseSync; lifecycle: CredentialLifecycle; credentials: CredentialStore; http: HttpTransport; redactor: Redactor; tokens: TokenSource;
  clock: Clock; now: () => number;
  /** One for all commands of this instance, so that they share the quota of an account. */
  pacers: GmailPacers;
  timings: EngineTimings; zone: LocalZone; kenotexDir: string | null; checkpoint: (name: ServiceCheckpoint) => Promise<void>;
  /** For a point inside a transaction. */
  checkpointNow: (name: ServiceCheckpoint) => void;
}

export function required<T>(value: T | null, what: string): T {
  if (value === null) throw new MailtrixError('not_found', `no such ${what}`);
  return value;
}

/** Row ids are shown as text. Anything else is an unknown id, not a usage error. */
export function rowId(id: string, what: string): number {
  if (!/^\d{1,15}$/.test(id)) throw new MailtrixError('not_found', `no such ${what}`);
  return Number(id);
}
