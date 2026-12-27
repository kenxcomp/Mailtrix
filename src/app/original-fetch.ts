import type { DatabaseSync } from 'node:sqlite';
import { attachmentName } from '../compose/attachment-name.ts';
import { sentType } from '../compose/attachment-type.ts';
import { createContentParser, type ExtractedFile } from '../content/parser.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig } from '../domain/types.ts';
import { discardStaged, stageFile } from '../storage/attachment-store.ts';
import { messagePlaces, readSource, storedParts, type StoredPart } from '../storage/source-messages.ts';
import { readTransaction } from '../storage/transaction.ts';
import type { StagedAttachment } from './attachment-files.ts';
import { readOriginal, type OriginalDeps } from './original-source.ts';
import { required } from './service-context.ts';

/** Which ones, by their place from 0, and what the message has already. */
export interface Wish { messageId: number; selection: readonly number[] | 'all'; taken: { files: number; bytes: number } }

/** Reads the original at the provider and puts the chosen attachments into the store under temporary names. The rest of it stays in memory. */
export async function fetchOriginals(deps: OriginalDeps & { home: string; db: DatabaseSync }, account: AccountConfig, { messageId, selection, taken }: Wish, signal: AbortSignal): Promise<StagedAttachment[]> {
  const { db, home } = deps;
  const { stored, original, isCut } = readTransaction(db, () => {
    const source = required(readSource(db, messageId), 'message');
    const { size, parts } = storedParts(db, messageId);
    // The size of a mail that was cut may be the one of its first part.
    return { stored: parts, isCut: source.attachmentsCut, original: { contentKey: source.contentKey, size: source.attachmentsCut ? Math.max(size, LIMITS.originalMaxBytes) : size, places: messagePlaces(db, messageId) } };
  });
  const limits = { files: LIMITS.attachmentsMax - taken.files, bytes: LIMITS.attachmentsMaxBytes - taken.bytes };
  const bytes = await readOriginal(deps, account, original, signal);
  const files = await extract(bytes, selection, limits);
  signal.throwIfAborted();
  if (!isSameList(files, stored, { isAll: selection === 'all', isCut })) throw new MailtrixError('conflict', 'the attachments of the original are not the stored ones');
  if (files.length === 0) throw new MailtrixError('invalid_input', 'the original has no attachments');
  const staged: StagedAttachment[] = [];
  try {
    for (const { position, filename, mimeType, bytes: content } of files) {
      staged.push({ ...await stageFile(home, [content], limits.bytes), filename: attachmentName(filename ?? ''), mime_type: sentType(mimeType), origin: 'original', source_position: position });
    }
    return staged;
  } catch (error) {
    discardStaged(staged);
    throw error;
  }
}

/** In a thread of its own, so that a mail which is hard to read does not hold up those that arrive. */
async function extract(source: Uint8Array, selection: Wish['selection'], limits: { files: number; bytes: number }): Promise<ExtractedFile[]> {
  const parser = createContentParser();
  try { return await parser.extract(source, selection, limits); } finally { await parser.close(); }
}

/** The user has chosen from the stored list. Only that of a mail which was cut can have been too short. */
function isSameList(files: readonly ExtractedFile[], stored: readonly StoredPart[], { isAll, isCut }: { isAll: boolean; isCut: boolean }): boolean {
  if (isAll && (isCut ? files.length < stored.length : files.length !== stored.length)) return false;
  return files.every(({ position, filename, mimeType }) => {
    const part = stored[position];
    return part ? part.filename === filename && part.mimeType === mimeType : isCut;
  });
}
