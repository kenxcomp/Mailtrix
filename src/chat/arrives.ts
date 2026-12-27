import { LIMITS } from '../domain/contracts/limits.ts';
import type { ChatContext } from './context.ts';
import type { ChatMessage } from './transport.ts';

const RETRY_MS = 2_000;

export interface Sending { id: string; signal: AbortSignal; tries: number; /** Asked again after each pause, and when its turn has come. */ isWanted?: () => boolean }

/**
 * Whether the service has clearly taken the message. What it asks to send later has not arrived, so it gets that again. After
 * an unclear answer only Feishu gets it again: it knows the message by its `id` and shows it once.
 */
export async function arrives(c: Pick<ChatContext, 'bot' | 'speaker' | 'sleep'>, chat: Parameters<ChatContext['speaker']['say']>[0], message: ChatMessage, { id, signal, tries, isWanted = () => true }: Sending): Promise<boolean> {
  for (let left = tries; ; left -= 1) {
    const outcome = await c.speaker.say(chat, message, id, signal, isWanted);
    if (outcome.kind === 'sent') return true;
    const waitMs = outcome.kind === 'retry' ? outcome.retryAfterMs ?? RETRY_MS : outcome.kind === 'unknown' && c.bot.kind === 'feishu' ? RETRY_MS : null;
    if (waitMs === null || left <= 1 || waitMs > LIMITS.chatTurnMs) return false;
    await c.sleep(waitMs);
    if (!isWanted()) return false;
  }
}
