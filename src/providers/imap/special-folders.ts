import { SPECIAL_FOLDERS, SPECIAL_USE, type SpecialFolder } from '../../domain/contracts/writes.ts';
import type { Secret } from '../../domain/secret.ts';
import type { EngineTimings, ImapAccountConfig } from '../../domain/types.ts';
import { closeConnection, openConnection } from './client.ts';
import { toSafeError } from './errors.ts';

/** The folders that the server itself marks (RFC 6154). A name is never taken as a hint. */
export async function readSpecialFolders(account: ImapAccountConfig, credential: Secret, signal: AbortSignal, timings: EngineTimings = {}): Promise<Partial<Record<SpecialFolder, string>>> {
  const { client, connectionError } = await openConnection(timings, account, credential, signal);
  try {
    // XLIST is an old extension and not one of the commands that this program sends.
    client.capabilities.delete('XLIST');
    const listed = await client.list().catch((error: unknown) => { throw toSafeError(error, connectionError()); });
    const flagsOf = ({ flags }: { flags: Set<string> }) => new Set([...flags].map((flag) => flag.toLowerCase()));
    const usable = listed.map((box) => ({ path: box.path, flags: flagsOf(box) })).filter(({ flags }) => !flags.has('\\noselect') && !flags.has('\\nonexistent'));
    return Object.fromEntries(SPECIAL_FOLDERS.flatMap((folder) => {
      const found = usable.find(({ flags }) => flags.has(SPECIAL_USE[folder].toLowerCase()));
      return found ? [[folder, found.path]] : [];
    }));
  } finally {
    await closeConnection(client);
  }
}
