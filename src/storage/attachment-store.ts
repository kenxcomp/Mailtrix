import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS } from '../domain/contracts/limits.ts';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';

/**
 * The only module that touches stored attachments (plan 4A, section 5): each file is named by the SHA-256 of its bytes and
 * never changes. A file means nothing without its row in `attachment_files`.
 */

/** Bytes on the disk under a temporary name. */
export interface StagedFile { path: string; sha256: string; size: number }

const TEMPORARY = '.tmp-';
const DIGEST = /^[0-9a-f]{64}$/;
const folderOf = (home: string) => join(home, HOME_FILES.attachments);

function ensureFolder(home: string): string {
  const folder = folderOf(home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const found = lstatSync(folder);
  if (!found.isDirectory()) throw new MailtrixError('conflict', `${HOME_FILES.attachments} in the Mailtrix home is not a folder`);
  if ((found.mode & 0o077) !== 0) chmodSync(folder, 0o700);
  return folder;
}

/** Writes a temporary file and returns only when it is on the disk. More than `maxBytes` is `message_too_large`. */
export async function stageFile(home: string, bytes: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, maxBytes: number): Promise<StagedFile> {
  const path = join(ensureFolder(home), `${TEMPORARY}${randomUUID()}`);
  const hash = createHash('sha256');
  let size = 0;
  const file = await open(path, 'wx', 0o600);
  try {
    for await (const piece of bytes) {
      size += piece.length;
      if (size > maxBytes) throw new MailtrixError('message_too_large', `the attachments of a message can have at most ${LIMITS.attachmentsMaxBytes} bytes together`);
      hash.update(piece);
      for (let written = 0; written < piece.length;) written += (await file.write(piece, written)).bytesWritten;
    }
    await file.sync();
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    await file.close();
  }
  return { path, sha256: hash.digest('hex'), size };
}

/**
 * Gives the files their final names. Call it inside the write transaction that adds their rows, before the rows: a
 * committed row then always has its bytes. It also replaces a file that exists, which could be damaged.
 */
export function keepStaged(home: string, staged: readonly StagedFile[]): void {
  if (staged.length === 0) return;
  for (const { path, sha256 } of staged) renameSync(path, join(folderOf(home), sha256));
  const folder = openSync(folderOf(home), 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}

export function discardStaged(staged: readonly StagedFile[]): void { for (const { path } of staged) rmSync(path, { force: true }); }

/** The bytes with this digest, or null if they are missing or are not what they were. */
export function readStored(home: string, { sha256, size }: { sha256: string; size: number }): Uint8Array | null {
  if (!DIGEST.test(sha256) || size > LIMITS.attachmentsMaxBytes) return null;
  let fd: number;
  try { fd = openSync(join(folderOf(home), sha256), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const found = fstatSync(fd);
    if (!found.isFile() || found.size !== size) return null;
    // Not from the pool that small buffers share, because the bytes may go to another thread.
    const bytes = Buffer.allocUnsafeSlow(size);
    let used = 0;
    for (let read = -1; read !== 0 && used < size; used += read) read = readSync(fd, bytes, used, size - used, null);
    return used === size && createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Whether a file with this digest and size is there, without reading it. */
export function isStored(home: string, { sha256, size }: { sha256: string; size: number }): boolean {
  const found = DIGEST.test(sha256) ? lstatSync(join(folderOf(home), sha256), { throwIfNoEntry: false }) : undefined;
  return found?.isFile() === true && found.size === size;
}

const listed = (home: string): string[] => {
  try { return readdirSync(folderOf(home)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
};

export const storeSize = (home: string): number => listed(home).reduce((sum, name) => sum + (lstatSync(join(folderOf(home), name), { throwIfNoEntry: false })?.size ?? 0), 0);

/** Deletes every file without a row, and temporary ones that no process can still be writing. Call it with the write lock. */
export function sweepStore(home: string, isNamed: (sha256: string) => boolean, now: number): void {
  for (const name of listed(home)) {
    const path = join(folderOf(home), name);
    if (DIGEST.test(name) ? !isNamed(name) : name.startsWith(TEMPORARY) && now - (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now) > LIMITS.attachmentTempKeepMs) rmSync(path, { force: true });
  }
}
