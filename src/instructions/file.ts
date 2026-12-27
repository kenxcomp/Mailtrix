import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstructionProblem } from '../domain/contracts/hub-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { normalized } from './source.ts';

export type InstructionFile = { text: string } | { problem: InstructionProblem };

const TEMPORARY = `.${HOME_FILES.instructions}.tmp-`;
const pathIn = (home: string) => join(home, HOME_FILES.instructions);

/** Reads `MAILTRIX.md`, bounded and without following a link or waiting for a pipe. Line ends become `\n`. */
export function readInstructionFile(home: string): InstructionFile {
  let fd: number;
  try {
    fd = openSync(pathIn(home), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // A socket cannot be opened, and a link is not followed.
    return { problem: code === 'ENOENT' ? 'missing' : code === 'ELOOP' || code === 'EOPNOTSUPP' || code === 'ENXIO' ? 'not_regular' : 'unreadable' };
  }
  try {
    if (!fstatSync(fd).isFile()) return { problem: 'not_regular' };
    // One byte more than allowed tells a file that is too large, also one that grows while it is read.
    const buffer = Buffer.alloc(LIMITS.instructionsMaxBytes + 1);
    let used = 0;
    for (let read = -1; read !== 0 && used < buffer.length; used += read) read = readSync(fd, buffer, used, buffer.length - used, null);
    if (used > LIMITS.instructionsMaxBytes) return { problem: 'too_large' };
    const text = decoded(buffer.subarray(0, used));
    return text === null || text.includes('\0') ? { problem: 'not_utf8' } : { text: normalized(text) };
  } catch {
    return { problem: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

function decoded(bytes: Uint8Array): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

/** The first half of a change: the text under a temporary name, on the disk. Returns the path. */
export function writeTemporary(home: string, text: string): string {
  sweepTemporary(home);
  const path = join(home, `${TEMPORARY}${randomUUID()}`);
  writeFileSync(path, text, { flag: 'wx', mode: 0o600, flush: true });
  return path;
}

/** The second half. The rename is what makes the text the one in force. */
export function putInPlace(home: string, temporary: string): void {
  try {
    renameSync(temporary, pathIn(home));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EISDIR' || code === 'ENOTEMPTY' || code === 'EEXIST') throw new MailtrixError('conflict', `${HOME_FILES.instructions} is a folder; move it away first`);
    throw error;
  }
  const folder = openSync(home, 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}

export const discardTemporary = (path: string): void => rmSync(path, { force: true });

/** What a process that died left behind. A younger one can belong to a change that is going on. */
function sweepTemporary(home: string): void {
  for (const name of readdirSync(home)) {
    if (!name.startsWith(TEMPORARY)) continue;
    const written = statSync(join(home, name), { throwIfNoEntry: false })?.mtimeMs;
    if (written !== undefined && Date.now() - written > LIMITS.attachmentTempKeepMs) rmSync(join(home, name), { force: true });
  }
}
