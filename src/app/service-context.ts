import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import type { CredentialStore, HttpTransport } from '../domain/ports.ts';
import type { Redactor } from '../credentials/redactor.ts';
import type { CredentialLifecycle } from './credential-lifecycle.ts';

export interface ServiceContext {
  db: DatabaseSync; lifecycle: CredentialLifecycle; credentials: CredentialStore; http: HttpTransport; redactor: Redactor; now: () => number;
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
