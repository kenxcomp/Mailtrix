import { SPECIAL_FOLDERS, SPECIAL_USE, type SpecialFolder } from '../../domain/contracts/writes.ts';
import type { Secret } from '../../domain/secret.ts';
import type { EngineTimings, ImapAccountConfig } from '../../domain/types.ts';
import { closeConnection, openConnection } from './client.ts';
import { listFolders } from './folder-move.ts';

/** The folders that the server itself marks (RFC 6154). A name is never taken as a hint. */
export async function readSpecialFolders(account: ImapAccountConfig, credential: Secret, signal: AbortSignal, timings: EngineTimings = {}): Promise<Partial<Record<SpecialFolder, string>>> {
  const connection = await openConnection(timings, account, credential, signal);
  try {
    const usable = await listFolders(connection);
    return Object.fromEntries(SPECIAL_FOLDERS.flatMap((folder) => {
      const found = usable.find(({ flags }) => flags.has(SPECIAL_USE[folder].toLowerCase()));
      return found ? [[folder, found.path]] : [];
    }));
  } finally {
    await closeConnection(connection.client);
  }
}
