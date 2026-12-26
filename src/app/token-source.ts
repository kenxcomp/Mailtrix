import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../credentials/redactor.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { TokenBundle } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccessTokens, Clock, CredentialStore, HttpTransport, Logger } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import type { OAuthAccountConfig } from '../domain/types.ts';
import { OAuthRefusal } from '../oauth/errors.ts';
import { checkScopes } from '../oauth/scopes.ts';
import { readTokens, refreshedScopes, refreshGrant, requestTokens, type OAuthClient } from '../oauth/token-endpoint.ts';
import { clearFailure, getStatus, setStatus } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { insertAccountNotices, withdrawAccountNotices } from '../storage/notification-store.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { StaleAccountError, type Owner } from '../storage/writer.ts';
import { statusAfterFailure } from '../sync/backoff.ts';
import { CredentialLifecycle } from './credential-lifecycle.ts';
import { currentAccount, loadBundle, type LoadedBundle } from './token-bundle.ts';

const ATTEMPTS = 5;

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

/** The refusal is already stored as the account's state, under the condition that the login was still the current one. */
export class RecordedLoginFailure extends MailtrixError {}
/** Another process stored a newer login meanwhile. */
class Superseded extends Error {}

interface Refresh { result: Promise<LoadedBundle | null>; waiting: number; request: AbortController }

export function createTokenSource(deps: TokenSourceDeps): TokenSource {
  const running = new Map<string, Refresh>();

  /**
   * Every caller for one account waits for the same request. It is given up only when nobody waits any more, and the
   * last caller stays until it has ended, because it may be storing the new login.
   */
  const refresh = async (owner: Owner, loaded: LoadedBundle, signal: AbortSignal): Promise<LoadedBundle | null> => {
    if (signal.aborted) throw stopped();
    const key = `${owner.id}\0${owner.generation}`;
    let current = running.get(key);
    if (!current) {
      const request = new AbortController();
      current = { waiting: 0, request, result: refreshOnce(deps, owner, loaded, request.signal).finally(() => running.delete(key)) };
      running.set(key, current);
    }
    const shared = current;
    shared.waiting += 1;
    const left = Promise.withResolvers<never>();
    const leave = () => {
      shared.waiting -= 1;
      if (shared.waiting === 0) shared.request.abort(); else left.reject(stopped());
    };
    signal.addEventListener('abort', leave, { once: true });
    try { return await Promise.race([shared.result, left.promise]); } finally { signal.removeEventListener('abort', leave); }
  };

  return {
    forAccount(owner) {
      /** Saves reading the Keychain for every request. The ref in the database still decides whether it is the right one. */
      let cached: LoadedBundle | null = null;
      const acquire = async (rejected: string | null, signal: AbortSignal): Promise<Secret> => {
        for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
          if (cached?.account.credentialRef !== currentAccount(deps.db, owner).credentialRef) cached = await loadBundle(deps, owner);
          const loaded = cached;
          const { access_token: token, expires_at: expiresAt } = loaded.bundle;
          if (token !== rejected && expiresAt - deps.clock.now().getTime() >= LIMITS.tokenRefreshMarginMs) return new Secret(token);
          // A refresh that ended while the Keychain was read has replaced this one.
          if (currentAccount(deps.db, owner).credentialRef !== loaded.account.credentialRef) continue;
          const refreshed = await refresh(owner, loaded, signal);
          if (!refreshed) continue;
          cached = refreshed;
          return new Secret(refreshed.bundle.access_token);
        }
        throw new MailtrixError('credential_unavailable', 'the stored login keeps changing');
      };
      return { get: (signal) => acquire(null, signal), replace: (rejected, signal) => acquire(rejected.reveal(), signal) };
    },
  };
}

const stopped = () => new MailtrixError('timeout', 'the request was stopped');

/** Null when another process replaced the login meanwhile, so the current one has to be looked at again. */
async function refreshOnce(deps: TokenSourceDeps, owner: Owner, { account, bundle }: LoadedBundle, signal: AbortSignal): Promise<LoadedBundle | null> {
  // A change of the policy gives the account a new generation, so what is read here holds until the result is stored.
  const { policy, grantedPolicy } = readWriteSettings(deps.db, owner.id);
  const client: OAuthClient = {
    provider: account.provider, tenant: account.tenant, clientId: account.clientId, slot: account.id, policy,
    clientSecret: bundle.client_secret === null ? null : new Secret(bundle.client_secret),
  };
  const response = await requestTokens(deps, client, refreshGrant(client, new Secret(bundle.refresh_token)), signal);
  let next: TokenBundle;
  try {
    const answer = readTokens(deps, client, response);
    if (answer.scopes) checkScopes(account.provider, answer.scopes, { needed: policy, agreed: grantedPolicy }, deps.redactor);
    next = {
      access_token: answer.accessToken.reveal(), refresh_token: answer.refreshToken?.reveal() ?? bundle.refresh_token, expires_at: answer.expiresAt,
      scopes: refreshedScopes(client, answer, bundle.scopes), client_secret: bundle.client_secret,
    };
  } catch (error) {
    await deps.checkpoint?.('oauth.refresh_answered', owner.id);
    const refused = error instanceof OAuthRefusal || (error instanceof MailtrixError && error.code === 'oauth_scope_missing');
    if (!refused) throw error;
    return recordRefusal(deps, owner, account, error.message);
  }
  await deps.checkpoint?.('oauth.refresh_answered', owner.id);
  return store(deps, owner, account, next);
}

/** Only while the refused login is still the current one. `accounts.test` changes no state, so there the caller only learns of it. */
async function recordRefusal(deps: TokenSourceDeps, owner: Owner, account: OAuthAccountConfig, message: string): Promise<null> {
  const { db, clock, actor } = deps;
  const superseded = await immediateWithRetry(db, () => {
    if (currentAccount(db, owner).credentialRef !== account.credentialRef) return true;
    if (actor === 'cli') return false;
    const now = clock.now().getTime();
    setStatus(db, owner.id, statusAfterFailure(getStatus(db, owner.id), { code: 'auth_failed', uncodedLoginRefusal: false }, now, 0));
    insertAccountNotices(db, owner, now);
    return false;
  });
  if (superseded) return null;
  throw new RecordedLoginFailure('auth_failed', message);
}

/** The new ref becomes active only if nobody else changed the account. The generation stays, so running work goes on. */
async function store(deps: TokenSourceDeps, owner: Owner, account: OAuthAccountConfig, bundle: TokenBundle): Promise<LoadedBundle | null> {
  const { db, clock, actor, checkpoint } = deps;
  const lifecycle = new CredentialLifecycle({
    ...deps, checkpoint: (name) => (name === 'account.backup_deleted' ? undefined : checkpoint?.(name, owner.id)),
  });
  const unchanged = () => { if (currentAccount(db, owner).credentialRef !== account.credentialRef) throw new Superseded(); };
  let credentialRef = '';
  try {
    await lifecycle.exclusive(async (steps) => {
      unchanged();
      await steps.storeBundle('oauth', bundle, (ref) => {
        unchanged();
        credentialRef = ref;
        db.prepare('UPDATE accounts SET credential_ref = ? WHERE id = ?').run(ref, owner.id);
        setRefState(db, account.credentialRef, 'deleting', clock.now().getTime());
        if (getStatus(db, owner.id).state === 'auth_failed') {
          clearFailure(db, owner.id);
          withdrawAccountNotices(db, owner);
        }
        writeAudit(db, { at: clock.now().getTime(), actor, event: 'credential.refreshed', accountId: owner.id, detail: { ref, kind: 'oauth' } });
      });
    });
  } catch (error) {
    if (error instanceof Superseded) return null;
    if (error instanceof StaleAccountError || !(error instanceof MailtrixError)) throw error;
    // The old login stays valid, so the next cycle simply tries again.
    throw new MailtrixError('credential_unavailable', 'the refreshed login could not be stored');
  }
  return { account: { ...account, credentialRef }, bundle };
}
