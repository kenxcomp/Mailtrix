import { LIMITS } from '../../domain/contracts/limits.ts';
import { TELEGRAM_API, type TelegramSecret } from '../../domain/contracts/oauth.ts';
import { ANSWER_MAX_BYTES, bodyOf, type ChannelAdapter } from './outcome.ts';

export const telegram: ChannelAdapter<TelegramSecret> = {
  request(message, { token }, { chatId, topicId }) {
    return {
      url: `${TELEGRAM_API}/bot${token}/sendMessage`, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId, text: telegramText(`${message.title}\n${message.body}`), link_preview_options: { is_disabled: true }, disable_notification: message.severity !== 'urgent',
        ...(topicId === undefined ? {} : { message_thread_id: topicId }),
      }),
      maxResponseBytes: ANSWER_MAX_BYTES, onLimit: 'truncate', direct: false,
    };
  },
  accepted: (response) => bodyOf(response)['ok'] === true,
  askedWaitMs(response) {
    const seconds = (bodyOf(response)['parameters'] as { retry_after?: unknown } | undefined)?.retry_after;
    return typeof seconds === 'number' && seconds > 0 ? Math.min(seconds * 1000, LIMITS.retryAfterCapMs) : null;
  },
};

/** Plain text can still mention people and name commands, so the characters that start them are replaced by their full-width forms. */
export function telegramText(text: string): string {
  const safe = text.replaceAll('@', '＠').replace(/(?<![\p{L}\p{N}_/])\/(?=[\p{L}\p{N}_])/gu, '／');
  return safe.slice(0, LIMITS.telegramMaxChars).toWellFormed();
}
