import { notImplemented } from '../domain/errors.ts';
import type { CredentialStore } from '../domain/ports.ts';

export interface KeychainOptions {
  /** Defaults to the user's default keychain. When set, the file must exist before every call. */
  keychainPath?: string;
  /** Defaults to /usr/bin/security. Tests use a recording wrapper. */
  securityPath?: string;
  timeoutMs?: number;
}
export function createKeychainStore(_options: KeychainOptions = {}): CredentialStore { return notImplemented('createKeychainStore'); }
