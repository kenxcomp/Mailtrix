import type { DatabaseSync } from 'node:sqlite';
import { assertWithinLimits, bytesOf } from '../approval/attachments.ts';
import { distinctNames } from '../compose/attachment-name.ts';
import { typeOfFile } from '../compose/attachment-type.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import { isNamed, namedBytes } from '../storage/attachment-files.ts';
import { discardStaged, keepStaged, type StagedFile } from '../storage/attachment-store.ts';
import type { AuditActor } from '../storage/audit.ts';
import { setAttachments } from '../storage/draft-attachments.ts';
import type { StoredDraft } from '../storage/drafts.ts';
import { stageLocalFile } from './local-file.ts';

/** A file that is on the disk under a temporary name, with all that its row will say. */
export interface StagedAttachment extends StagedFile { filename: string; mime_type: string; origin: AttachedFile['origin']; source_position: number | null }

/** Removes the temporary files if `work` fails. After a crash the clean-up finds them. */
export async function orDiscard<T>(staged: readonly StagedAttachment[], work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) { discardStaged(staged); throw error; }
}

/** Copies files of the user. `taken`: the bytes that the message has already. Leaves nothing behind if one is refused. */
export async function stageLocalFiles(home: string, paths: readonly string[], taken = 0): Promise<StagedAttachment[]> {
  if (paths.length > LIMITS.attachmentsMax) throw new MailtrixError('invalid_input', `a message can have at most ${LIMITS.attachmentsMax} attachments`);
  const staged: StagedAttachment[] = [];
  try {
    for (const path of paths) {
      const { name, ...file } = await stageLocalFile(home, path, LIMITS.attachmentsMaxBytes - taken - staged.reduce((sum, { size }) => sum + size, 0));
      staged.push({ ...file, filename: name, mime_type: typeOfFile(name), origin: 'file', source_position: null });
    }
    return staged;
  } catch (error) {
    discardStaged(staged);
    throw error;
  }
}

/**
 * Stores `files` as those of the draft from now on; the ones that are staged get their final names. Call it inside the
 * write transaction, in which `draft` was read.
 */
export function storeAttachments(db: DatabaseSync, home: string, actor: AuditActor, draft: StoredDraft, files: readonly (AttachedFile | StagedAttachment)[], change: Parameters<typeof setAttachments>[4], now: number): void {
  assertWithinLimits(files);
  const names = distinctNames(files.map(({ filename }) => filename));
  const staged = files.filter((file) => 'path' in file);
  const added = new Map(staged.filter(({ sha256 }) => !isNamed(db, sha256)).map(({ sha256, size }) => [sha256, size]));
  if (namedBytes(db) + [...added.values()].reduce((sum, size) => sum + size, 0) > LIMITS.attachmentStoreMaxBytes) {
    throw new MailtrixError('conflict', 'the store for attachments is full; discard drafts with attachments first');
  }
  keepStaged(home, staged);
  setAttachments(db, actor, draft, files.map(({ sha256, size, mime_type, origin, source_position }, index) => ({ sha256, filename: names[index]!, mime_type, size, origin, source_position })), change, now);
}

/** Those of the original in one place, where the earlier ones were, and the local files around them as before. */
export function withOriginals<T extends { origin: AttachedFile['origin'] }>(files: readonly T[], originals: readonly T[]): T[] {
  const first = files.findIndex(({ origin }) => origin === 'original');
  const local = files.filter(({ origin }) => origin === 'file');
  const before = first < 0 ? local.length : first;
  return [...local.slice(0, before), ...originals, ...local.slice(before)];
}

/** What the files of the user take from the limits of the message. */
export function localFiles(files: readonly Pick<AttachedFile, 'origin' | 'size'>[]): { files: number; bytes: number } {
  const local = files.filter(({ origin }) => origin === 'file');
  return { files: local.length, bytes: bytesOf(local) };
}
