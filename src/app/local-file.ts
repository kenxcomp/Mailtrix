import { constants, realpathSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, sep } from 'node:path';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { discardStaged, stageFile, type StagedFile } from '../storage/attachment-store.ts';

const PIECE = 1024 * 1024;
const refused = (why: string) => new MailtrixError('invalid_input', `the file to attach ${why}`);

/** Copies a file of the user into the store. Messages never name it, because they may be logged. */
export async function stageLocalFile(home: string, path: string, maxBytes: number): Promise<StagedFile & { name: string }> {
  let target: string;
  // Once. The name stays the one that the user gave.
  try { target = realpathSync.native(path); } catch { throw refused('does not exist or cannot be read'); }
  const own = realpathSync.native(home).toLowerCase();
  // The database and the files of other accounts are here.
  if (target.toLowerCase() === own || target.toLowerCase().startsWith(own + sep)) throw refused('is inside the Mailtrix home');
  let file: FileHandle;
  try { file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw refused('does not exist or cannot be read'); }
  try {
    const before = await file.stat();
    if (!before.isFile()) throw refused('is not a regular file');
    if (before.size > maxBytes) throw new MailtrixError('message_too_large', `the attachments of a message can have at most ${LIMITS.attachmentsMaxBytes} bytes together`);
    const staged = await stageFile(home, pieces(file), maxBytes);
    const after = await file.stat();
    if (staged.size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      discardStaged([staged]);
      throw new MailtrixError('conflict', 'the file to attach changed while it was read');
    }
    return { ...staged, name: basename(path) };
  } finally {
    await file.close();
  }
}

async function* pieces(file: FileHandle): AsyncGenerator<Uint8Array> {
  for (;;) {
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(PIECE), 0, PIECE, null);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
  }
}
