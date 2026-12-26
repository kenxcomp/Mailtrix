import { randomUUID } from 'node:crypto';
import { assertStorable } from '../credentials/keychain.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { TokenBundle } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';
import { Secret } from '../domain/secret.ts';
import type { OAuthAccountConfig } from '../domain/types.ts';
import { runLogin } from '../oauth/login.ts';
import { beyondPolicy, checkScopes, type ScopeBounds } from '../oauth/scopes.ts';
import type { OAuthClient } from '../oauth/token-endpoint.ts';
import { clearFailure, getAccount, getProfile, insertAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { readIdentity } from './feed-sessions.ts';
import type { OAuthLogin } from './login.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { NewOAuthAccount } from './services.ts';
import { loadBundle } from './token-bundle.ts';
import { validOAuthAccount } from './validation.ts';

type Target = Pick<OAuthAccountConfig, 'id' | 'provider' | 'address' | 'clientId' | 'tenant' | 'remoteIdentity'>;

export async function addOAuthAccount(context: ServiceContext, input: NewOAuthAccount, login: OAuthLogin): Promise<void> {
  const { db, now, lifecycle } = context;
  const { mailboxes, ...config } = validOAuthAccount(input);
  assertMethod(config, login);
  const refuse = () => {
    if (getAccount(db, config.id)) throw new MailtrixError('conflict', 'an account with this id already exists');
    if (config.llmProfileId !== null) required(getProfile(db, config.llmProfileId), 'model profile');
  };
  // Also before the login, so that nobody logs in for nothing.
  refuse();
  const secret = config.provider === 'gmail' ? await askSecret(context, config.id, login) : null;
  const { bundle, identity } = await logIn(context, { ...config, remoteIdentity: null }, { needed: 'read_only', agreed: 'read_only' }, secret, login);
  await lifecycle.exclusive((steps) => steps.storeBundle('oauth', bundle, (ref) => {
    refuse();
    insertAccount(db, { ...config, generation: randomUUID(), credentialRef: ref, remoteIdentity: identity, enabled: true }, mailboxes, now());
    const audit = (event: Parameters<typeof writeAudit>[1]['event'], detail: object) => writeAudit(db, { at: now(), actor: 'cli', event, accountId: config.id, detail: { ...detail } });
    audit('account.added', { egress_policy: config.egressPolicy, mailboxes: mailboxes.length });
    audit('credential.stored', { ref, kind: 'oauth' });
    if (config.llmProfileId !== null) audit('llm_profile.assigned', { profile: config.llmProfileId });
  }));
}

/** Repeats the login with the scopes of the current policy. An answer without more than these also forgets an earlier, wider consent. */
export async function reauthorizeAccount(context: ServiceContext, id: string, login: OAuthLogin): Promise<void> {
  const { db, now } = context;
  const seen = required(getAccount(db, id), 'account');
  if (seen.provider === 'imap') throw new MailtrixError('invalid_input', 'this account uses a password; run "mailtrix account set-password"');
  const { policy, grantedPolicy } = readWriteSettings(db, id);
  await renewLogin(context, seen, { needed: policy, agreed: grantedPolicy }, login, (scopes) => {
    if (beyondPolicy(seen.provider, scopes, policy).length === 0) db.prepare('UPDATE accounts SET granted_policy = ? WHERE id = ?').run(policy, id);
    writeAudit(db, { at: now(), actor: 'cli', event: 'account.reauthorized', accountId: id, detail: {} });
  });
}

/**
 * A new login for the account as the caller has `seen` it. Keeps mail and cursors. The new generation ends running work
 * and lets a failed account start again. `also` runs in the transaction that stores the login.
 */
export async function renewLogin(context: ServiceContext, seen: OAuthAccountConfig, bounds: ScopeBounds, login: OAuthLogin, also: (scopes: string[]) => void): Promise<void> {
  const { db, now, lifecycle } = context;
  const { id } = seen;
  assertMethod(seen, login);
  const secret = seen.provider === 'gmail' ? await storedSecret(context, seen, login) : null;
  const { bundle, identity } = await logIn(context, seen, bounds, secret, login);
  await lifecycle.exclusive((steps) => steps.storeBundle('oauth', bundle, (ref) => {
    const current = getAccount(db, id);
    // Not the ref: a refresh may have changed it during the login.
    if (current?.generation !== seen.generation) throw new MailtrixError('conflict', 'the account changed during the login');
    db.prepare('UPDATE accounts SET credential_ref = ?, generation = ?, remote_identity = ? WHERE id = ?').run(ref, randomUUID(), identity, id);
    setRefState(db, current.credentialRef, 'deleting', now());
    clearFailure(db, id);
    also(bundle.scopes);
    writeAudit(db, { at: now(), actor: 'cli', event: 'credential.stored', accountId: id, detail: { ref, kind: 'oauth' } });
  }));
}

function assertMethod(account: Pick<Target, 'provider'>, login: OAuthLogin): void {
  if (login.method === 'device_code' && account.provider !== 'outlook') throw new MailtrixError('invalid_input', 'a login with a device code is only possible for outlook');
}

/** Logs in and checks everything of plan 2, section 6.3 before the caller stores the result. */
async function logIn({ http, clock, redactor }: ServiceContext, account: Target, bounds: ScopeBounds, clientSecret: Secret | null, login: OAuthLogin): Promise<{ bundle: TokenBundle; identity: string }> {
  const client: OAuthClient = { provider: account.provider, tenant: account.tenant, clientId: account.clientId, clientSecret, slot: account.id, policy: bounds.needed };
  const answer = await runLogin({ http, clock, redactor }, client, account.address, login);
  if (answer.scopes === null) throw new MailtrixError('oauth_scope_missing', 'the login service did not name the granted permissions');
  checkScopes(account.provider, answer.scopes, bounds, redactor);
  if (answer.refreshToken === null) throw new MailtrixError('oauth_failed', 'the login service gave no permission for longer use (no refresh token)');
  const identity = await readIdentity(account.provider, { http, clock }, answer.accessToken, login.signal).catch((error: unknown) => {
    throw login.signal?.aborted ? new MailtrixError('oauth_failed', 'the login was stopped') : error;
  });
  if (!sameMailbox(account, identity)) {
    throw new MailtrixError('oauth_failed', account.remoteIdentity === null ? 'the login belongs to another address than the one given' : 'the login belongs to another mailbox than this account');
  }
  return {
    identity: account.provider === 'gmail' ? account.address : identity,
    bundle: {
      access_token: answer.accessToken.reveal(), refresh_token: answer.refreshToken.reveal(), expires_at: answer.expiresAt, scopes: answer.scopes, client_secret: clientSecret?.reveal() ?? null,
    },
  };
}

/** Outlook: a first login cannot be compared with the given address, `Mail.Read` does not reveal it. */
function sameMailbox(account: Target, identity: string): boolean {
  if (account.provider === 'gmail') return identity.toLowerCase() === (account.remoteIdentity ?? account.address).toLowerCase();
  return account.remoteIdentity === null || account.remoteIdentity === identity;
}

async function askSecret({ redactor }: ServiceContext, slot: string, login: OAuthLogin): Promise<Secret | null> {
  const secret = await login.clientSecret?.() ?? null;
  if (secret === null) return null;
  // It becomes part of a bundle, which is stored in several items.
  assertStorable(secret, LIMITS.bundleMaxBytes);
  redactor.register(secret, `${slot}:client_secret`);
  return secret;
}

/** The stored one, unless the user replaces it or the bundle is lost. */
async function storedSecret(context: ServiceContext, account: OAuthAccountConfig, login: OAuthLogin): Promise<Secret | null> {
  if (login.replaceClientSecret) return askSecret(context, account.id, login);
  try {
    const { bundle } = await loadBundle(context, account);
    return bundle.client_secret === null ? null : new Secret(bundle.client_secret);
  } catch (error) {
    if (error instanceof MailtrixError && error.code === 'credential_missing') return askSecret(context, account.id, login);
    throw error;
  }
}
