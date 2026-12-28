import { LIMITS } from '../../domain/contracts/limits.ts';
import type { ChatIdentity, ChatFile, InboundMessage } from '../transport.ts';

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
/** Telegram's ids have at most 52 significant bits. */
const id = (value: unknown): string | null => (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0 ? String(value) : null);

/** Things that a message can be instead of a text or a file. Notices of the service, such as a new member, are none. */
const OTHERS = ['sticker', 'animation', 'video_note', 'location', 'venue', 'contact', 'poll', 'dice', 'story', 'paid_media', 'game', 'checklist'];

/** The number of an update, or null for something that is none. */
export function updateId(update: unknown): number | null {
  const value = fields(update)?.['update_id'];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** What an update says and who sent it, or null if it holds no message. Decides nothing. */
export function messageOf(update: unknown, bot: ChatIdentity): InboundMessage | null {
  const number = updateId(update);
  const message = fields(fields(update)?.['message']);
  const chat = fields(message?.['chat']);
  const chatId = id(chat?.['id']);
  if (number === null || !message || !chat || chatId === null || typeof message['date'] !== 'number') return null;
  const from = fields(message['from']);
  const userId = id(from?.['id']);
  const isForwarded = message['forward_origin'] !== undefined || message['forward_date'] !== undefined || message['forward_from'] !== undefined;
  const written = text(message['text']) ?? text(message['caption']);
  const files = filesOf(message);
  const isTooLong = written !== null && written.length > LIMITS.telegramTextMaxChars;
  return {
    key: String(number), userId: userId ?? '', chatId, chatType: chat['type'] === 'private' ? 'private' : 'group', sentAt: message['date'] * 1000,
    isPerson: userId !== null && from?.['is_bot'] !== true && message['sender_chat'] === undefined && message['is_automatic_forward'] !== true && message['via_bot'] === undefined,
    typed: isForwarded || isTooLong || written === null ? null : withoutMention(written, bot.name),
    quoted: isForwarded ? written?.slice(0, LIMITS.telegramTextMaxChars) ?? null : quotedIn(message, bot),
    files: isForwarded ? [] : files,
    leftOut: isTooLong ? 'too_long' : isForwarded && files.length > 0 ? 'forwarded_file' : files.length === 0 && OTHERS.some((name) => message[name] !== undefined) ? 'other' : null,
  };
}

/** In a group a message has to begin with the name of the bot. Null if it says nothing else. */
function withoutMention(written: string, name: string): string | null {
  const mention = `@${name}`;
  const start = written.trimStart();
  const rest = start.slice(0, mention.length).toLowerCase() === mention.toLowerCase() && !/^[A-Za-z0-9_]/.test(start.slice(mention.length)) ? start.slice(mention.length).replace(/^[\s,:]+/, '') : written;
  return rest.trim() === '' ? null : rest;
}

/** The text that somebody answers to, unless the bot wrote it: that is known here and can hold a code. */
function quotedIn(message: Fields, bot: ChatIdentity): string | null {
  const original = fields(message['reply_to_message']);
  if (original && id(fields(original['from'])?.['id']) === bot.externalId) return null;
  const quoted = text(fields(message['quote'])?.['text']) ?? text(original?.['text']) ?? text(original?.['caption']);
  return quoted?.slice(0, LIMITS.telegramTextMaxChars) ?? null;
}

function filesOf(message: Fields): ChatFile[] {
  const messageId = String(message['message_id'] ?? '');
  const one = (kind: ChatFile['kind'], value: unknown): ChatFile[] => {
    const file = fields(value);
    const fileId = text(file?.['file_id']);
    return file && fileId !== null ? [{ kind, id: fileId, messageId, name: text(file['file_name']), size: typeof file['file_size'] === 'number' ? file['file_size'] : null }] : [];
  };
  const photos = Array.isArray(message['photo']) ? message['photo'] as unknown[] : [];
  // The last size is the largest.
  return [...one('document', message['document']), ...one('photo', photos.at(-1)), ...one('audio', message['audio']), ...one('video', message['video']), ...one('voice', message['voice'])];
}
