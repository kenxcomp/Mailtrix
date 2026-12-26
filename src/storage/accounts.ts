import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { AccountState, EgressPolicy, LlmProviderKind, OAuthProviderKind, TlsMode } from '../domain/contracts/enums.ts';
import type { AccountConfig, LlmProfile } from '../domain/types.ts';

type Row = Record<string, SQLOutputValue>;

function toAccount(row: Row): AccountConfig {
  const common = {
    id: String(row['id']), generation: String(row['generation']), credentialRef: String(row['credential_ref']),
    label: String(row['label']), address: String(row['address']),
    pollSeconds: Number(row['poll_seconds']), trustedAuthservIds: JSON.parse(String(row['trusted_authserv_ids'])) as string[],
    egressPolicy: row['egress_policy'] as EgressPolicy, llmProfileId: row['llm_profile_id'] as string | null,
    enabled: row['enabled'] === 1,
  };
  if (row['provider'] !== 'imap') {
    return {
      ...common, provider: row['provider'] as OAuthProviderKind, clientId: String(row['oauth_client_id']),
      tenant: row['oauth_tenant'] as string | null, remoteIdentity: row['remote_identity'] as string | null,
    };
  }
  return {
    ...common, provider: 'imap', host: String(row['host']), port: Number(row['port']), tlsMode: row['tls_mode'] as TlsMode,
    trustedCertPem: row['trusted_cert_pem'] as string | null, username: String(row['username']),
  };
}

export function listAccounts(db: DatabaseSync): AccountConfig[] {
  return db.prepare('SELECT * FROM accounts ORDER BY id').all().map(toAccount);
}

export function getAccount(db: DatabaseSync, id: string): AccountConfig | null {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return row ? toAccount(row) : null;
}

export function insertAccount(db: DatabaseSync, account: AccountConfig, mailboxes: string[], createdAt: number): void {
  const imap = account.provider === 'imap' ? account : null;
  const oauth = account.provider === 'imap' ? null : account;
  db.prepare(`INSERT INTO accounts (id, generation, credential_ref, label, provider, address, host, port, tls_mode, trusted_cert_pem,
      username, poll_seconds, trusted_authserv_ids, egress_policy, llm_profile_id, enabled, created_at, oauth_client_id, oauth_tenant, remote_identity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    account.id, account.generation, account.credentialRef, account.label, account.provider, account.address, imap?.host ?? null,
    imap?.port ?? null, imap?.tlsMode ?? null, imap?.trustedCertPem ?? null, imap?.username ?? null, account.pollSeconds,
    JSON.stringify(account.trustedAuthservIds), account.egressPolicy, account.llmProfileId, account.enabled ? 1 : 0, createdAt,
    oauth?.clientId ?? null, oauth?.tenant ?? null, oauth?.remoteIdentity ?? null,
  );
  db.prepare('INSERT INTO account_status (account_id) VALUES (?)').run(account.id);
  const insert = db.prepare('INSERT INTO mailboxes (account_id, path) VALUES (?, ?)');
  for (const path of mailboxes) insert.run(account.id, path);
}

export interface AccountStatus {
  state: AccountState; errorCode: string | null; failures: number;
  /** Already includes `retryAfterUntil`. */
  nextAttemptAt: number | null; lastSuccessAt: number | null;
  /** Until when the server asked to wait. */
  retryAfterUntil?: number | null;
}

export function getStatus(db: DatabaseSync, accountId: string): AccountStatus {
  const row = db.prepare('SELECT * FROM account_status WHERE account_id = ?').get(accountId);
  return {
    state: (row?.['state'] ?? 'ok') as AccountState, errorCode: (row?.['error_code'] ?? null) as string | null,
    failures: Number(row?.['failures'] ?? 0), nextAttemptAt: (row?.['next_attempt_at'] ?? null) as number | null,
    lastSuccessAt: (row?.['last_success_at'] ?? null) as number | null, retryAfterUntil: (row?.['retry_after_until'] ?? null) as number | null,
  };
}

export function setStatus(db: DatabaseSync, accountId: string, status: AccountStatus): void {
  db.prepare(`INSERT INTO account_status (account_id, state, error_code, failures, next_attempt_at, last_success_at, retry_after_until) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (account_id) DO UPDATE SET state = excluded.state, error_code = excluded.error_code, failures = excluded.failures,
      next_attempt_at = excluded.next_attempt_at, last_success_at = excluded.last_success_at, retry_after_until = excluded.retry_after_until`)
    .run(accountId, status.state, status.errorCode, status.failures, status.nextAttemptAt, status.lastSuccessAt, status.retryAfterUntil ?? null);
}

/** Forgets a failure, for a new credential and `resume`. */
export function clearFailure(db: DatabaseSync, accountId: string): void {
  setStatus(db, accountId, { ...getStatus(db, accountId), state: 'ok', errorCode: null, failures: 0, nextAttemptAt: null, retryAfterUntil: null });
}

export function listMailboxPaths(db: DatabaseSync, accountId: string): string[] {
  return db.prepare('SELECT path FROM mailboxes WHERE account_id = ? ORDER BY id').all(accountId).map((r) => String(r['path']));
}

function toProfile(row: Row): LlmProfile {
  return {
    id: String(row['id']), generation: String(row['generation']), credentialRef: row['credential_ref'] as string | null,
    provider: row['provider'] as LlmProviderKind, baseUrl: String(row['base_url']), model: String(row['model']),
    runsLocally: row['runs_locally'] === 1, dailyLimit: Number(row['daily_limit']),
  };
}

export function listProfiles(db: DatabaseSync): LlmProfile[] {
  return db.prepare('SELECT * FROM llm_profiles ORDER BY id').all().map(toProfile);
}

export function getProfile(db: DatabaseSync, id: string): LlmProfile | null {
  const row = db.prepare('SELECT * FROM llm_profiles WHERE id = ?').get(id);
  return row ? toProfile(row) : null;
}

export function insertProfile(db: DatabaseSync, profile: LlmProfile): void {
  db.prepare('INSERT INTO llm_profiles (id, generation, credential_ref, provider, base_url, model, runs_locally, daily_limit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(profile.id, profile.generation, profile.credentialRef, profile.provider, profile.baseUrl, profile.model, profile.runsLocally ? 1 : 0, profile.dailyLimit);
}
