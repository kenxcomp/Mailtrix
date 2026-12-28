import type { ChatBotKind, ChatType } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { Clock } from '../domain/ports.ts';
import type { ChatContext } from './context.ts';
import { BotChanged } from './inbound.ts';
import type { ChatMessage, SendOutcome, StillWanted } from './transport.ts';

const MINUTE_MS = 60_000;

/** How a message ended for which there was a request. */
export type MadeRequest = Exclude<SendOutcome, { kind: 'unwanted' }>;
/** Sends a message and gives it its row in the log if there was a request, also if only the repetition of a refused one was stopped. */
export async function sendAudited(send: () => Promise<SendOutcome>, audit: (outcome: MadeRequest) => Promise<void>): Promise<SendOutcome> {
  let outcome: SendOutcome;
  try { outcome = await send(); } catch (error) {
    if (error instanceof BotChanged && error.refused !== null) await audit({ kind: 'rejected', code: error.refused });
    throw error;
  }
  if (outcome.kind !== 'unwanted') await audit(outcome);
  else if (outcome.refused !== undefined) await audit({ kind: 'rejected', code: outcome.refused });
  return outcome;
}

export interface SpeakerDeps {
  kind: ChatBotKind; clock: Clock;
  send: (chatId: string, message: ChatMessage, id: string, signal: AbortSignal, isWanted: StillWanted) => Promise<SendOutcome>;
  /** One row in the log for each message with a request, however it ended. */
  audit: (outcome: MadeRequest) => Promise<void>;
}

/** Everything that one bot writes goes through here, one message after the other in each chat and no faster than the service wants. */
export function createSpeaker({ kind, clock, send, audit }: SpeakerDeps): ChatContext['speaker'] {
  /** The end of the last message to each chat, and when the newest ones were over: one that took long may have arrived only then. */
  const lines = new Map<string, { last: Promise<unknown>; recent: number[] }>();
  const now = () => clock.now().getTime();

  /** The first message does not wait. A time in the future means that the clock was set back. */
  async function turn(recent: number[], type: ChatType, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const at = now();
      while (recent.length > 0 && (recent[0]! <= at - MINUTE_MS || recent[0]! > at)) recent.shift();
      const next = recent.length === 0 ? at : recent.at(-1)! + LIMITS.chatSendIntervalMs;
      const isFull = kind === 'telegram' && type === 'group' && recent.length >= LIMITS.telegramGroupPerMinute;
      const wait = Math.max(next, isFull ? recent.at(-LIMITS.telegramGroupPerMinute)! + MINUTE_MS : 0) - at;
      if (wait <= 0) { recent.push(at); return; }
      await clock.sleep(wait, signal);
    }
  }

  return {
    say(chat, message, id, signal, isWanted) {
      let line = lines.get(chat.id);
      if (!line) lines.set(chat.id, line = { last: Promise.resolve(), recent: [] });
      const { recent } = line;
      const said = line.last.then(async () => {
        await turn(recent, chat.type, signal);
        return sendAudited(() => send(chat.id, message, id, signal, isWanted).finally(() => { recent[recent.length - 1] = now(); }), audit);
      });
      line.last = said.catch(() => {});
      return said;
    },
  };
}
