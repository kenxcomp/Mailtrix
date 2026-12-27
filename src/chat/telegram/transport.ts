import { LIMITS } from '../../domain/contracts/limits.ts';
import type { Clock } from '../../domain/ports.ts';
import type { ChatFile, ChatIdentity, ChatMessage, ChatSink, ChatTransport, SendOutcome, StillWanted } from '../transport.ts';
import type { TelegramApi } from './api.ts';
import { messageOf, updateId } from './updates.ts';

/** A poll that ends at once without a message is not repeated at once. */
const IDLE_MS = 1_000;

export class TelegramTransport implements ChatTransport {
  readonly #api: TelegramApi;
  readonly #bot: ChatIdentity;
  readonly #clock: Clock;
  readonly #pollMs: number;
  constructor(api: TelegramApi, { bot, clock, pollMs }: { bot: ChatIdentity; clock: Clock; pollMs: number }) { this.#api = api; this.#bot = bot; this.#clock = clock; this.#pollMs = pollMs; }

  identify(signal: AbortSignal): Promise<ChatIdentity> { return this.#api.getMe(signal); }

  /** The next poll tells Telegram that everything before its offset has arrived, so it comes after the messages are stored. */
  async run(sink: ChatSink, signal: AbortSignal): Promise<void> {
    for (;;) {
      const began = this.#clock.now().getTime();
      const cursor = sink.cursor();
      const updates = await this.#api.getUpdates(cursor === null ? null : Number(cursor), { seconds: LIMITS.chatPollSeconds, ms: this.#pollMs }, signal);
      sink.connected();
      const last = updates.map(updateId).findLast((id) => id !== null);
      if (last === undefined || last === null) {
        if (this.#clock.now().getTime() - began < IDLE_MS) await this.#clock.sleep(IDLE_MS, signal);
        continue;
      }
      await sink.store(updates.flatMap((update) => messageOf(update, this.#bot) ?? []), String(last + 1));
    }
  }

  /** Telegram knows no id for a message, so one that was sent without a clear answer can stand there twice. */
  send(chatId: string, message: ChatMessage, _id: string, signal: AbortSignal, isWanted: StillWanted): Promise<SendOutcome> { return this.#api.send(chatId, message, signal, isWanted); }
  download({ id }: ChatFile, maxBytes: number, signal: AbortSignal, isWanted: StillWanted): Promise<Uint8Array> { return this.#api.download(id, maxBytes, signal, isWanted); }
}
