import { SPECIAL_USE } from '../../domain/contracts/writes.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Secret } from '../../domain/secret.ts';
import type { EngineTimings, ImapAccountConfig } from '../../domain/types.ts';
import { closeConnection, isSameMailbox, openConnection, type ImapConnection } from './client.ts';
import { toSafeError } from './errors.ts';

export interface ListedFolder { path: string; /** In lower case. */ flags: ReadonlySet<string> }
/** Moving there is deleting or quarantining. The archive is no such folder. */
const REFUSED = (['trash', 'junk', 'drafts', 'sent'] as const).map((folder) => SPECIAL_USE[folder].toLowerCase());

/** The folders that can hold mail, with what the server marks. */
export async function listFolders({ client, connectionError }: ImapConnection): Promise<ListedFolder[]> {
  // XLIST is an old extension and not one of the commands that this program sends.
  client.capabilities.delete('XLIST');
  const listed = await client.list().catch((error: unknown) => { throw toSafeError(error, connectionError()); });
  return listed.map(({ path, flags }) => ({ path, flags: new Set([...flags].map((flag) => flag.toLowerCase())) }))
    .filter(({ flags }) => !flags.has('\\noselect') && !flags.has('\\nonexistent'));
}

/** Asks the server whether mail can be moved to this folder, and returns its name as the server writes it. Changes nothing. */
export async function checkDestination(connection: ImapConnection, folder: string, refusedFolders: readonly string[]): Promise<string> {
  const { client } = connection;
  const found = (await listFolders(connection)).find(({ path }) => isSameMailbox(client, path, folder));
  if (!found) throw new MailtrixError('mailbox_missing', 'the server has no folder with this name');
  if (REFUSED.some((flag) => found.flags.has(flag)) || refusedFolders.some((path) => isSameMailbox(client, path, folder))) {
    throw new MailtrixError('invalid_input', 'this is the folder for trash, junk, drafts or sent mail; name one of your own folders');
  }
  return found.path;
}

/** The same question on a connection of its own, for a preview. `assertWanted` is asked before the connection, right before the login and before the request. */
export async function findFolder(account: ImapAccountConfig, credential: Secret, folder: string, refusedFolders: readonly string[], signal: AbortSignal, assertWanted: () => void, timings: EngineTimings = {}): Promise<string> {
  assertWanted();
  const connection = await openConnection(timings, account, credential, signal, assertWanted);
  try { assertWanted(); return await checkDestination(connection, folder, refusedFolders); } finally { await closeConnection(connection.client); }
}
