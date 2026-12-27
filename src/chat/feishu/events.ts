import { CHAT_EXTERNAL_IDS, FEISHU_MESSAGE_EVENT } from '../../domain/contracts/chat-names.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { ChatFile, InboundMessage } from '../transport.ts';

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const matching = (value: unknown, form: RegExp): string | null => (typeof value === 'string' && form.test(value) ? value : null);
const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,150}$/;

/** `ignored`: another app, or an event that is no message. Null: not in the form of an event. */
export type EventReading = InboundMessage | 'ignored' | null;

/** Who sent what. Feishu marks no single forwarded message, so one counts as typed (plan 4B, section 11). */
export function messageOfEvent(body: unknown, about: { appId: string; botId: string }): EventReading {
  const header = fields(fields(body)?.['header']);
  if (!header) return null;
  if (header['app_id'] !== about.appId || header['event_type'] !== FEISHU_MESSAGE_EVENT) return 'ignored';
  const event = fields(fields(body)?.['event']);
  const message = fields(event?.['message']);
  const sender = fields(event?.['sender']);
  const key = matching(message?.['message_id'], MESSAGE_ID);
  const chatId = matching(message?.['chat_id'], CHAT_EXTERNAL_IDS.feishu.chat);
  const sentAt = Number(message?.['create_time']);
  if (!message || !sender || key === null || chatId === null || !Number.isSafeInteger(sentAt) || sentAt <= 0) return null;
  const userId = matching(fields(sender['sender_id'])?.['open_id'], CHAT_EXTERNAL_IDS.feishu.user);
  const content = contentOf(message, key, about.botId);
  const isTooLong = content.typed !== null && content.typed.length > LIMITS.feishuTextMaxChars;
  return {
    key, userId: userId ?? '', chatId, chatType: message['chat_type'] === 'p2p' ? 'private' : 'group', sentAt, isPerson: userId !== null && sender['sender_type'] === 'user',
    typed: isTooLong ? null : content.typed, quoted: null, files: content.files, leftOut: isTooLong ? 'too_long' : content.isOther ? 'other' : null,
  };
}

interface Content { typed: string | null; files: ChatFile[]; isOther: boolean }
interface Mention { key: string; isBot: boolean; name: string }

function contentOf(message: Fields, messageId: string, botId: string): Content {
  let content: Fields | null = null;
  try { content = fields(JSON.parse(String(message['content']))); } catch { /* As for something that cannot be read here. */ }
  const other: Content = { typed: null, files: [], isOther: true };
  if (!content) return other;
  const mentions = mentionsOf(message['mentions'], botId);
  const file = (kind: ChatFile['kind'], id: unknown, name: unknown = null): Content => {
    const key = matching(id, /^[A-Za-z0-9_-]{1,200}$/);
    return key === null ? other : { typed: null, files: [{ kind, id: key, messageId, name: text(name), size: null }], isOther: false };
  };
  switch (message['message_type']) {
    case 'text': return { typed: textOf(typeof content['text'] === 'string' ? content['text'] : '', mentions), files: [], isOther: false };
    case 'post': return postOf(content, messageId, mentions, botId);
    case 'file': return file('document', content['file_key'], content['file_name']);
    case 'image': return file('photo', content['image_key']);
    case 'audio': return file('voice', content['file_key']);
    case 'media': return file('video', content['file_key'], content['file_name']);
    // Also a merged forward, whose parts cannot be read, and stickers.
    default: return other;
  }
}

function mentionsOf(value: unknown, botId: string): Mention[] {
  return (Array.isArray(value) ? value as unknown[] : []).flatMap((one) => {
    const mention = fields(one);
    const key = text(mention?.['key']);
    return mention && key !== null ? [{ key, isBot: fields(mention['id'])?.['open_id'] === botId, name: text(mention['name']) ?? 'someone' }] : [];
  });
}

/** Placeholders become names. The bot at the start is no part of what was said to it. */
function textOf(written: string, mentions: readonly Mention[]): string | null {
  let rest = written;
  const bot = mentions.find(({ key, isBot }) => isBot && isPlaceholder(written.trimStart(), key));
  if (bot) rest = written.trimStart().slice(bot.key.length).replace(/^[\s,:]+/, '');
  // Longest first, because one key can be the start of another.
  for (const { key, name } of [...mentions].sort((a, b) => b.key.length - a.key.length)) rest = rest.replaceAll(key, () => `@${name}`);
  return rest.trim() === '' ? null : rest;
}
const isPlaceholder = (start: string, key: string): boolean => start.startsWith(key) && !/^\d/.test(start.slice(key.length));

/** A text with styles, typed by the user too. */
function postOf(content: Fields, messageId: string, mentions: readonly Mention[], botId: string): Content {
  // Without the name of a language in an event, with one in a message that a program made.
  const post = Array.isArray(content['content']) ? content : Object.values(content).map(fields).find((one) => Array.isArray(one?.['content'])) ?? null;
  if (!post) return { typed: null, files: [], isOther: true };
  const files: ChatFile[] = [];
  const lines = (post['content'] as unknown[]).map((line) => (Array.isArray(line) ? line as unknown[] : []).map((node) => {
    const { tag, ...rest } = fields(node) ?? {};
    switch (tag) {
      case 'at': return rest['user_id'] === botId || mentions.some(({ key, isBot }) => isBot && key === rest['user_id']) ? BOT : `@${text(rest['user_name']) ?? 'someone'}`;
      case 'a': return `${text(rest['text']) ?? ''} ${text(rest['href']) ?? ''}`.trim();
      case 'img': case 'media': {
        const id = matching(tag === 'img' ? rest['image_key'] : rest['file_key'], /^[A-Za-z0-9_-]{1,200}$/);
        if (id !== null) files.push({ kind: tag === 'img' ? 'photo' : 'video', id, messageId, name: null, size: null });
        return '';
      }
      default: return typeof rest['text'] === 'string' ? rest['text'] : '';
    }
  }).join(''));
  const written = [...(text(post['title']) === null ? [] : [String(post['title'])]), ...lines].join('\n').trimStart();
  const typed = (written.startsWith(BOT) ? written.slice(BOT.length).replace(/^[\s,:]+/, '') : written).replaceAll(BOT, '@bot').trim();
  return { typed: typed === '' ? null : typed, files, isOther: typed === '' && files.length === 0 };
}
/** Stands for the bot until the start is known. No text of a message can hold it. */
const BOT = '\0bot\0';
