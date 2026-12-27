import type { DatabaseSync } from 'node:sqlite';
import type { TlsMode } from '../domain/contracts/enums.ts';
import { ICLOUD_PRESET, ICLOUD_SMTP_PRESET } from '../domain/contracts/settings.ts';
import type { SentCopyMode, WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ImapAccountConfig, SmtpConfig, SpecialFolders, WriteSettings } from '../domain/types.ts';

/** `not_found` if the account is gone. */
export function readWriteSettings(db: DatabaseSync, accountId: string): WriteSettings {
  const row = db.prepare(`SELECT write_policy, granted_policy, smtp_host, smtp_port, smtp_tls_mode, smtp_username, smtp_trusted_cert_pem, smtp_sent_copy, folders_json
    FROM accounts WHERE id = ?`).get(accountId);
  if (!row) throw new MailtrixError('not_found', 'no such account');
  return {
    policy: row['write_policy'] as WritePolicy, grantedPolicy: row['granted_policy'] as WritePolicy,
    smtp: row['smtp_host'] === null ? null : {
      host: String(row['smtp_host']), port: Number(row['smtp_port']), tlsMode: row['smtp_tls_mode'] as TlsMode, username: String(row['smtp_username']),
      trustedCertPem: row['smtp_trusted_cert_pem'] as string | null, sentCopy: row['smtp_sent_copy'] as SentCopyMode,
    },
    folders: JSON.parse(String(row['folders_json'])) as SpecialFolders,
  };
}

/** Moving a message there is deleting or quarantining it, which has a policy of its own. The archive is no such folder. */
export const refusedFolders = ({ folders }: Pick<WriteSettings, 'folders'>): string[] => (['junk', 'trash', 'drafts', 'sent'] as const).flatMap((name) => folders[name]?.path ?? []);

/** Always with a new generation: running work of the account ends, and a login or refresh that began earlier cannot be stored. */
export function storeWritePolicy(db: DatabaseSync, accountId: string, policy: WritePolicy, grantedPolicy: WritePolicy, generation: string): void {
  db.prepare('UPDATE accounts SET write_policy = ?, granted_policy = ?, generation = ? WHERE id = ?').run(policy, grantedPolicy, generation, accountId);
}

export function storeFolders(db: DatabaseSync, accountId: string, folders: SpecialFolders): void {
  db.prepare('UPDATE accounts SET folders_json = ? WHERE id = ?').run(JSON.stringify(folders), accountId);
}

export function storeSmtp(db: DatabaseSync, accountId: string, smtp: SmtpConfig): void {
  db.prepare('UPDATE accounts SET smtp_host = ?, smtp_port = ?, smtp_tls_mode = ?, smtp_username = ?, smtp_trusted_cert_pem = ?, smtp_sent_copy = ? WHERE id = ?')
    .run(smtp.host, smtp.port, smtp.tlsMode, smtp.username, smtp.trustedCertPem, smtp.sentCopy, accountId);
}

/** How the account sends: what the user stored, or the preset of iCloud. Null means that it cannot send yet. */
export function smtpOf(account: ImapAccountConfig, { smtp }: Pick<WriteSettings, 'smtp'>): SmtpConfig | null {
  if (smtp) return smtp;
  if (account.host.toLowerCase() !== ICLOUD_PRESET.host) return null;
  return { ...ICLOUD_SMTP_PRESET, username: account.address, trustedCertPem: null, sentCopy: 'append' };
}
