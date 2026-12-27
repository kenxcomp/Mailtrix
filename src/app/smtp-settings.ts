import { ICLOUD_SMTP_PRESET } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ImapAccountConfig } from '../domain/types.ts';
import { openSmtp } from '../providers/smtp/client.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { storeSmtp } from '../storage/write-settings.ts';
import { required, type ServiceContext } from './service-context.ts';
import { validSmtp } from './validation.ts';
import type { SmtpSettings } from './write-services.ts';

const TIMEOUT_MS = 90_000;

/** `account set-smtp`. Logs in with the password of the account before anything is stored. No mail is sent. */
export async function setSmtp(context: ServiceContext, id: string, settings: SmtpSettings): Promise<void> {
  const { db, credentials, timings, now } = context;
  const seen = required(getAccount(db, id), 'account');
  if (seen.provider !== 'imap') throw new MailtrixError('invalid_input', 'only an IMAP account has SMTP settings; this provider sends the mail itself');
  const smtp = validSmtp(withPreset(settings, seen));
  const { connection } = await openSmtp(smtp, await credentials.get(seen.credentialRef), AbortSignal.timeout(TIMEOUT_MS), timings);
  connection.quit();
  await immediateWithRetry(db, () => {
    if (getAccount(db, id)?.generation !== seen.generation) throw new MailtrixError('conflict', 'the account changed while its mail server was being checked');
    storeSmtp(db, id, smtp);
    writeAudit(db, { at: now(), actor: 'cli', event: 'account.smtp_changed', accountId: id, detail: { sent_copy: smtp.sentCopy } });
  });
}

function withPreset({ preset, ...own }: SmtpSettings, account: ImapAccountConfig): SmtpSettings & { username: string } {
  if (preset === undefined) return { username: account.username, ...own };
  if (preset !== 'icloud') throw new MailtrixError('invalid_input', 'the only preset is icloud');
  const { host, tlsMode } = ICLOUD_SMTP_PRESET;
  return { host, tlsMode, username: account.address, ...own };
}
