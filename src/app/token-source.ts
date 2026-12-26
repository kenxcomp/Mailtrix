import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../credentials/redactor.ts';
import { notImplemented } from '../domain/errors.ts';
import type { AccessTokens, Clock, CredentialStore, HttpTransport, Logger } from '../domain/ports.ts';

/** Points of one refresh where a test may simulate a crash or pause, in this order. `credential.*` as in `ServiceCheckpoint`. */
export type TokenCheckpoint =
  | 'oauth.refresh_answered' | 'credential.ref_created' | 'credential.item_written' | 'credential.committed' | 'credential.before_cleanup';

export interface TokenSourceDeps {
  home: string; db: DatabaseSync; clock: Clock; credentials: CredentialStore; http: HttpTransport; redactor: Redactor; logger: Logger;
  /** Writer of the audit rows. */
  actor: 'daemon' | 'cli';
  checkpoint?: (name: TokenCheckpoint, accountId: string) => void | Promise<void>;
}

/** Loads token bundles, refreshes each once for all callers and stores the result (plan 2, section 6.3). One per process and home. */
export interface TokenSource {
  /** Tokens of one generation of an account. Fails with `conflict` once the account has another generation or is gone. */
  forAccount(owner: { id: string; generation: string }): AccessTokens;
}

export function createTokenSource(_deps: TokenSourceDeps): TokenSource {
  return notImplemented('OAuth token source');
}
