import { TELEGRAM_API } from '../../src/domain/contracts/oauth.ts';
import type { Clock } from '../../src/domain/ports.ts';
import type { VendorHost, VendorNet, VendorReply, VendorRequest } from './vendor-net.ts';

const DAY = 24 * 60 * 60 * 1000;
const FILE_LIMIT = 20_000_000;
/** What `getFile` and `sendMessage` need of a chat or user. */
export interface TelegramUser { id: number; is_bot?: boolean; first_name?: string; username?: string }
export interface TelegramMessage { message_id: number; from?: TelegramUser; chat: { id: number; type: 'private' | 'group' | 'supergroup' }; date: number; text?: string; caption?: string; [field: string]: unknown }
export interface TelegramEntity { type: string; offset: number; length: number; language?: string }
export interface TelegramSent { chat: number; text: string; entities: TelegramEntity[]; previewOff: boolean; at: number; raw: Record<string, unknown> }

export const refusal = (status: number, description: string, parameters?: object): VendorReply => ({ status, json: { ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) } });

/** One bot. Updates stay until a higher `offset` confirms them, and for at most a day of the test clock. */
export class FakeTelegramBot {
  readonly id: number;
  readonly token: string;
  readonly username: string;
  /** Not empty: a webhook is set, and `getUpdates` is refused with 409. */
  webhook = '';
  /** Another program polls: the same answer. */
  taken = false;
  /** The token was revoked. */
  revoked = false;
  nextUpdate = 1000;
  updates: { update_id: number; at: number; message: TelegramMessage }[] = [];
  /** Every message that the bot wrote and Telegram took, in order. */
  readonly sent: TelegramSent[] = [];
  /** The query of every `getUpdates`. */
  readonly polls: { offset: number | null; timeout: number; limit: number | null; allowed: unknown; at: number }[] = [];
  readonly files = new Map<string, { path: string; bytes: Uint8Array }>();
  readonly #clock: Clock;
  #nextMessage = 1;
  readonly #waiting = new Set<() => void>();

  constructor(clock: Clock, { token, username }: { token: string; username: string }) {
    this.#clock = clock; this.token = token; this.username = username; this.id = Number(token.split(':')[0]);
  }

  /** A message from a user. `from` 42 in the private chat 42 if not said otherwise. `extra` holds further fields of the message. */
  say(text: string | null, { from = 42, chat = from, extra = {}, date }: { from?: number | TelegramUser | null; chat?: number | TelegramUser | null; extra?: Record<string, unknown>; date?: Date } = {}): TelegramMessage {
    const user = typeof from === 'number' ? { id: from, is_bot: false, first_name: `User ${from}` } : from;
    const chatId = typeof chat === 'number' ? chat : chat?.id ?? 42;
    const message: TelegramMessage = {
      message_id: this.#nextMessage++, ...(user ? { from: user } : {}), chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' },
      date: Math.floor((date ?? this.#clock.now()).getTime() / 1000), ...(text === null ? {} : { text }), ...extra,
    };
    this.push(message);
    return message;
  }
  push(message: TelegramMessage): number {
    const update_id = this.nextUpdate++;
    this.updates.push({ update_id, at: this.#clock.now().getTime(), message });
    this.release();
    return update_id;
  }
  /** Gives a file an id, for the field `document`, `photo`, … of a message. */
  file(bytes: Uint8Array, path = `documents/file_${this.files.size}.bin`): string {
    const id = `file-id-${this.files.size + 1}`;
    this.files.set(id, { path, bytes });
    return id;
  }
  /** Ends every poll that waits. */
  release(): void { const waiting = [...this.#waiting]; this.#waiting.clear(); for (const wake of waiting) wake(); }
  texts(chat = 42): string[] { return this.sent.filter((one) => one.chat === chat).map(({ text }) => text); }

  async answer(method: string, body: Record<string, unknown>): Promise<VendorReply> {
    const ok = (result: unknown): VendorReply => ({ json: { ok: true, result } });
    if (this.revoked) return refusal(401, 'Unauthorized');
    switch (method) {
      case 'getMe': return ok({ id: this.id, is_bot: true, first_name: 'Mail bot', username: this.username, can_join_groups: true, can_read_all_group_messages: false });
      case 'getWebhookInfo': return ok({ url: this.webhook, has_custom_certificate: false, pending_update_count: this.updates.length });
      case 'getUpdates': return this.#poll(body);
      case 'sendMessage': return this.#send(body);
      case 'getFile': {
        const file = this.files.get(String(body['file_id']));
        if (!file) return refusal(400, 'Bad Request: invalid file_id');
        if (file.bytes.length > FILE_LIMIT) return refusal(400, 'Bad Request: file is too big');
        return ok({ file_id: body['file_id'], file_unique_id: 'u', file_size: file.bytes.length, file_path: file.path });
      }
      default: return refusal(404, 'Not Found');
    }
  }

  async #poll(body: Record<string, unknown>): Promise<VendorReply> {
    const { offset, timeout = 0, limit, allowed_updates } = body as { offset?: number; timeout?: number; limit?: number; allowed_updates?: unknown };
    const now = this.#clock.now().getTime();
    this.polls.push({ offset: offset ?? null, timeout, limit: limit ?? null, allowed: allowed_updates, at: now });
    if (this.webhook !== '') return refusal(409, "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first");
    if (this.taken) return refusal(409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running');
    if (offset !== undefined) this.updates = this.updates.filter(({ update_id }) => update_id >= offset);
    this.updates = this.updates.filter(({ at }) => at > now - DAY);
    const found = () => this.updates.slice(0, limit ?? 100).map(({ update_id, message }) => ({ update_id, message }));
    if (found().length === 0 && timeout > 0) {
      const over = new AbortController();
      await Promise.race([new Promise<void>((resolve) => { this.#waiting.add(resolve); }), this.#clock.sleep(timeout * 1000, over.signal).catch(() => {})]);
      over.abort(new Error('answered'));
      if (this.taken || this.webhook !== '') return refusal(409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running');
    }
    return { json: { ok: true, result: found() } };
  }

  #send(body: Record<string, unknown>): VendorReply {
    const { chat_id, text, entities = [], link_preview_options, parse_mode } = body as { chat_id?: number | string; text?: string; entities?: TelegramEntity[]; link_preview_options?: { is_disabled?: boolean }; parse_mode?: string };
    if (typeof text !== 'string' || text.trim() === '') return refusal(400, 'Bad Request: message text is empty');
    if (parse_mode !== undefined) return refusal(400, 'fake: styles come as entities, so that nobody has to escape text');
    if (text.length > 4096) return refusal(400, 'Bad Request: message is too long');
    if (entities.some(({ offset, length }) => !Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 1 || offset + length > text.length)) return refusal(400, 'Bad Request: entity out of the text');
    const coded = entities.filter(({ type }) => type === 'pre' || type === 'code');
    if (coded.some((code) => entities.some((other) => other !== code && other.offset < code.offset + code.length && code.offset < other.offset + other.length))) return refusal(400, 'fake: pre and code cannot hold or meet another entity');
    this.sent.push({ chat: Number(chat_id), text, entities, previewOff: link_preview_options?.is_disabled === true, at: this.#clock.now().getTime(), raw: body });
    return { json: { ok: true, result: { message_id: this.#nextMessage++, chat: { id: chat_id }, date: Math.floor(this.#clock.now().getTime() / 1000), text } } };
  }
}

/** The Bot API for any number of bots. Use `host.intercept` for a fault before the effect and `host.after` for one after it. */
export class FakeTelegram {
  readonly host: VendorHost;
  readonly bots: Map<string, FakeTelegramBot>;
  readonly #clock: Clock;
  private constructor(host: VendorHost, clock: Clock, bots: Map<string, FakeTelegramBot>) { this.host = host; this.#clock = clock; this.bots = bots; }
  static async start(net: VendorNet, clock: Clock): Promise<FakeTelegram> {
    const bots = new Map<string, FakeTelegramBot>();
    const host = await net.host(TELEGRAM_API, async (request) => {
      const { token, method, path } = telegramCall(request);
      const bot = bots.get(token);
      if (!bot) return refusal(401, 'Unauthorized');
      if (path !== null) {
        const file = [...bot.files.values()].find((one) => one.path === path);
        return file && !bot.revoked && request.method === 'GET' ? { headers: { 'content-type': 'application/octet-stream' }, body: file.bytes } : { status: 404, json: { ok: false, error_code: 404, description: 'Not Found' } };
      }
      return bot.answer(method, request.body === '' ? {} : JSON.parse(request.body) as Record<string, unknown>);
    });
    return new FakeTelegram(host, clock, bots);
  }
  add(token = CHAT_TELEGRAM_TOKEN, username = 'mailtrix_test_bot'): FakeTelegramBot {
    const bot = new FakeTelegramBot(this.#clock, { token, username });
    this.bots.set(token, bot);
    return bot;
  }
}
export const CHAT_TELEGRAM_TOKEN = '987654321:chat-bot-token-fixture_BBBB';

/** The parts of an address. `path` is that of a file. */
export function telegramCall({ url }: Pick<VendorRequest, 'url'>): { token: string; method: string; path: string | null } {
  const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
  if (file) return { token: file[1]!, method: 'file', path: file[2]! };
  const call = /^\/bot([^/]+)\/([^/]+)$/.exec(url.pathname);
  return { token: call?.[1] ?? '', method: call?.[2] ?? '', path: null };
}
