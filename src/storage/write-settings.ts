import type { DatabaseSync } from 'node:sqlite';
import type { TlsMode } from '../domain/contracts/enums.ts';
import type { SentCopyMode, WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { SpecialFolders, WriteSettings } from '../domain/types.ts';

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
