import type { DatabaseSync } from 'node:sqlite';
import { readBundle } from '../credentials/bundle.ts';
import type { Redactor } from '../credentials/redactor.ts';
import { tokenBundleSchema, type TokenBundle } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { CredentialStore } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import type { OAuthAccountConfig } from '../domain/types.ts';
import { getAccount } from '../storage/accounts.ts';
import { partsOf } from '../storage/credential-refs.ts';
import { StaleAccountError, type Owner } from '../storage/writer.ts';

const READ_ATTEMPTS = 3;

export interface BundleReader { db: DatabaseSync; credentials: CredentialStore; redactor: Redactor }
export interface LoadedBundle { account: OAuthAccountConfig; bundle: TokenBundle }

/** The account as it is stored now. Fails when it has another generation or is gone. */
export function currentAccount(db: DatabaseSync, owner: Owner): OAuthAccountConfig {
  const account = getAccount(db, owner.id);
  if (account?.generation !== owner.generation || account.provider === 'imap') throw new StaleAccountError();
  return account;
}

/**
 * Reads the bundle behind the account's current ref. Another process may retire a bundle while it is being read: a
 * failed read counts only if the ref is still the same.
 */
export async function loadBundle({ db, credentials, redactor }: BundleReader, owner: Owner): Promise<LoadedBundle> {
  for (let attempt = 1; ; attempt += 1) {
    const account = currentAccount(db, owner);
    const { credentialRef: ref } = account;
    try {
      const bundle = await readBundle(credentials, ref, partsOf(db, ref), tokenBundleSchema);
      registerBundle(redactor, owner.id, bundle);
      return { account, bundle };
    } catch (error) {
      if (currentAccount(db, owner).credentialRef === ref) throw error;
      if (attempt >= READ_ATTEMPTS) throw new MailtrixError('credential_unavailable', 'the stored login keeps changing');
    }
  }
}

export function registerBundle(redactor: Redactor, slot: string, bundle: TokenBundle): void {
  redactor.register(new Secret(bundle.access_token), `${slot}:access_token`);
  redactor.register(new Secret(bundle.refresh_token), `${slot}:refresh_token`);
  if (bundle.client_secret !== null) redactor.register(new Secret(bundle.client_secret), `${slot}:client_secret`);
}
