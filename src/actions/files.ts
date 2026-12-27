import type { DatabaseSync } from 'node:sqlite';
import { mayUseFiles } from '../approval/files.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { OutgoingMessage } from '../domain/ports.ts';
import { readStored } from '../storage/attachment-store.ts';

/** The last look at the stored files. The message is built from these very bytes, so what happens to a file later changes nothing. */
export function loadFiles(db: DatabaseSync, home: string, accountId: string, files: readonly AttachedFile[]): OutgoingMessage['parts']['files'] {
  if (!mayUseFiles(db, accountId, files)) throw unavailable();
  return files.map((file) => {
    const bytes = readStored(home, file);
    if (bytes === null) throw unavailable();
    return { file, bytes };
  });
}
const unavailable = () => new MailtrixError('attachment_unavailable', 'a file of this message is missing or was changed');
