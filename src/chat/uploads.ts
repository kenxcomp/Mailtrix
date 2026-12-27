import { attachmentName } from '../compose/attachment-name.ts';
import { typeOfFile } from '../compose/attachment-type.ts';
import { orDiscard, type StagedAttachment } from '../app/attachment-files.ts';
import { quotedLine } from '../approval/preview.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { addFile, isNamed, namedBytes } from '../storage/attachment-files.ts';
import { keepStaged, stageFile } from '../storage/attachment-store.ts';
import { getAccount } from '../storage/accounts.ts';
import { required } from '../app/service-context.ts';
import { addUpload, listUploads } from '../storage/chat-files.ts';
import { finishMessage } from '../storage/chat-inbox.ts';
import type { ChatContext, Turn } from './context.ts';
import { attachUpload } from './drafting.ts';
import { BotChanged } from './inbound.ts';
import { assertCurrent } from './standing.ts';
import type { ChatFile, ChatMessage } from './transport.ts';
import { accountLines, code, conversationOf, currentDraft, fileLine, fileWarnings, isWithheld } from './views.ts';

/** Files that the listed user sent (plan 4B, section 6.11). They wait 24 hours for a draft of the same conversation and account. */

const IMAGES: readonly [extension: string, start: readonly number[]][] = [['png', [0x89, 0x50, 0x4e, 0x47]], ['gif', [0x47, 0x49, 0x46, 0x38]], ['webp', [0x52, 0x49, 0x46, 0x46]]];

/** What the sender claims about the type is ignored: the name decides, as it does for whoever gets the file. */
function nameOf({ kind, name }: ChatFile, bytes: Uint8Array, bot: ChatContext['bot'], now: number): string {
  if (name !== null) return attachmentName(name);
  const image = IMAGES.find(([, start]) => start.every((byte, index) => bytes[index] === byte))?.[0] ?? 'jpg';
  const extension = { document: 'bin', photo: image, audio: 'mp3', video: 'mp4', voice: bot.kind === 'telegram' ? 'ogg' : 'opus' }[kind];
  return `${kind}-${new Date(now).toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '')}.${extension}`;
}

/** Loads one file and keeps it. Nothing stays behind if it is refused. */
async function keepFile(c: ChatContext, t: Turn, file: ChatFile): Promise<{ place: number; staged: StagedAttachment }> {
  const { db, home } = c;
  const maxBytes = c.bot.kind === 'telegram' ? LIMITS.telegramFileMaxBytes : LIMITS.feishuFileMaxBytes;
  const tooLarge = () => new MailtrixError('message_too_large', `a file from this chat can have at most ${maxBytes} bytes`);
  if (file.size !== null && file.size > maxBytes) throw tooLarge();
  if (listUploads(db, t, c.now()).length >= LIMITS.chatUploadsMax) throw new MailtrixError('conflict', `${LIMITS.chatUploadsMax} files wait already; put them into a draft first`);
  assertCurrent(c);
  const bytes = await c.load(file, maxBytes, t.signal);
  const filename = nameOf(file, bytes, c.bot, c.now());
  const staged: StagedAttachment = { ...await stageFile(home, [bytes], maxBytes), filename, mime_type: typeOfFile(filename), origin: 'file', source_position: null };
  return orDiscard([staged], () => c.writer.run(required(getAccount(db, t.accountId), 'account'), () => {
    const now = c.now();
    // Loading takes time too.
    assertCurrent(c);
    conversationOf(db, t);
    if (listUploads(db, t, now).length >= LIMITS.chatUploadsMax) throw new MailtrixError('conflict', `${LIMITS.chatUploadsMax} files wait already; put them into a draft first`);
    if (namedBytes(db) + (isNamed(db, staged.sha256) ? 0 : staged.size) > LIMITS.attachmentStoreMaxBytes) throw new MailtrixError('conflict', 'the store for attachments is full; discard drafts with attachments first');
    keepStaged(home, [staged]);
    addUpload(db, t, addFile(db, t.accountId, staged, now), now);
    // From here on a second try would keep the file twice.
    finishMessage(db, t.inboxId);
    return { place: listUploads(db, t, now).length, staged };
  }));
}

/** Null if it is in the draft now. Else why not: the file itself is kept already. */
async function attached(c: ChatContext, t: Turn, place: number): Promise<MailtrixError | null> {
  try { await attachUpload(c, t, place); return null; } catch (error) {
    if (!(error instanceof MailtrixError) || error instanceof BotChanged || t.signal.aborted) throw error;
    return error;
  }
}

/** Takes the files of one message. `alone`: it said nothing else, so with a draft open they go right into it. Resolves with what to tell. */
export async function takeFiles(c: ChatContext, t: Turn, files: readonly ChatFile[], alone: boolean): Promise<ChatMessage> {
  const lines = [...accountLines(c, t)];
  for (const file of files) {
    try {
      const { place, staged } = await keepFile(c, t, file);
      const about = [...fileLine(staged), ...fileWarnings([staged])];
      const refused = alone && currentDraft(c.db, t)?.state === 'ready' && !isWithheld(c, t) ? await attached(c, t, place) : undefined;
      if (refused === null) lines.push('Attached to the draft:', ...about);
      else lines.push(`Received as number ${place}:`, ...about, ...(refused ? [`It could not be put into the draft: ${refused.safeMessage}.`] : []), `Put it into a draft with: /attach ${place}`);
    } catch (error) {
      if (!(error instanceof MailtrixError) || error instanceof BotChanged || t.signal.aborted) throw error;
      lines.push('A file was not taken:', ...(file.name === null ? [] : [quotedLine(file.name)]), `${error.safeMessage}.`);
    }
  }
  return [code(lines)];
}
