import { SPECIAL_FOLDERS, type SpecialFolder } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ImapAccountConfig, SpecialFolders } from '../domain/types.ts';
import { readSpecialFolders } from '../providers/imap/special-folders.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { readWriteSettings, storeFolders } from '../storage/write-settings.ts';
import { required, type ServiceContext } from './service-context.ts';
import { validMailbox, validSpecialFolder } from './validation.ts';

const TIMEOUT_MS = 90_000;

type Found = Partial<Record<SpecialFolder, string>>;

/** Logs in and reads which folders the server marks. */
export async function askSpecialFolders({ credentials, timings }: ServiceContext, account: ImapAccountConfig): Promise<Found> {
  return readSpecialFolders(account, await credentials.get(account.credentialRef), AbortSignal.timeout(TIMEOUT_MS), timings);
}

/** What the user has set stays. A folder that the server no longer marks is no longer known. */
export function mergeFolders(stored: SpecialFolders, found: Found): SpecialFolders {
  return Object.fromEntries(SPECIAL_FOLDERS.flatMap((folder) => {
    const own = stored[folder];
    if (own?.origin === 'user') return [[folder, own]];
    const path = found[folder];
    return path === undefined ? [] : [[folder, { path, origin: 'server' }]];
  }));
}

/** `account set-folder`. A path is stored as given, null asks the server for its own folder. */
export async function setSpecialFolder(context: ServiceContext, id: string, name: SpecialFolder, path: string | null): Promise<void> {
  const { db, now } = context;
  const folder = validSpecialFolder(name);
  const seen = required(getAccount(db, id), 'account');
  if (seen.provider !== 'imap') throw new MailtrixError('invalid_input', 'only an IMAP account has folder settings; this provider knows its own folders');
  const found = path === null ? (await askSpecialFolders(context, seen))[folder] : validMailbox(path, 'imap');
  if (found === undefined) throw new MailtrixError('mailbox_missing', `the server does not name a folder for ${folder}; give its path instead`);
  await immediateWithRetry(db, () => {
    if (getAccount(db, id)?.generation !== seen.generation) throw new MailtrixError('conflict', 'the account changed while its folder was being set');
    storeFolders(db, id, { ...readWriteSettings(db, id).folders, [folder]: { path: found, origin: path === null ? 'server' : 'user' } });
    writeAudit(db, { at: now(), actor: 'cli', event: 'account.folder_changed', accountId: id, detail: { folder, origin: path === null ? 'server' : 'user' } });
  });
}
