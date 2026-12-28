import { LIMITS } from '../../domain/contracts/limits.ts';
import { TELEGRAM_API } from '../../domain/contracts/oauth.ts';
import type { ErrorCode } from '../../domain/contracts/enums.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { HttpResponse } from '../../domain/ports.ts';
import type { Secret } from '../../domain/secret.ts';
import type { ChatIdentity, ChatMessage, SendOutcome, StillWanted } from '../transport.ts';
import { callVendor, fileOf, objectOf, outcomeOfFailure, type CallDeps, type VendorCall } from '../vendor-call.ts';
import { telegramMessage } from './entities.ts';

const REFUSALS: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['auth_failed', 'channel_rejected', 'conflict']);
type CallOptions = Pick<VendorCall, 'timeoutMs' | 'isWanted'>;

/** The requests of one bot. The token stands in every address, so nothing here repeats an address. */
export class TelegramApi {
  readonly #deps: CallDeps;
  readonly #token: Secret;
  constructor(deps: CallDeps, token: Secret) { this.#deps = deps; this.#token = token; }

  async getMe(signal: AbortSignal): Promise<ChatIdentity> {
    const { id, username, first_name } = await this.#object('getMe', {}, signal);
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw unreadable();
    return { externalId: String(id), name: typeof username === 'string' && username !== '' ? username : typeof first_name === 'string' ? first_name : String(id) };
  }
  /** Whether another program gets the messages at an address. Mailtrix never removes it. */
  async hasWebhook(signal: AbortSignal): Promise<boolean> {
    const { url } = await this.#object('getWebhookInfo', {}, signal);
    return typeof url === 'string' && url !== '';
  }
  async getUpdates(offset: number | null, timeouts: { seconds: number; ms: number }, signal: AbortSignal): Promise<unknown[]> {
    const result = await this.#call('getUpdates', { ...(offset === null ? {} : { offset }), timeout: timeouts.seconds, limit: LIMITS.chatPollRows, allowed_updates: ['message'] }, signal, { timeoutMs: timeouts.ms });
    if (!Array.isArray(result)) throw unreadable();
    return result;
  }
  async send(chatId: string, message: ChatMessage, signal: AbortSignal, isWanted: StillWanted): Promise<SendOutcome> {
    const { text, entities } = telegramMessage(message);
    try {
      await this.#call('sendMessage', { chat_id: Number(chatId), text, ...(entities.length === 0 ? {} : { entities }), link_preview_options: { is_disabled: true } }, signal, { isWanted });
      return { kind: 'sent' };
    } catch (error) {
      return outcomeOfFailure(error, REFUSALS);
    }
  }
  async download(fileId: string, maxBytes: number, signal: AbortSignal, isWanted: StillWanted): Promise<Uint8Array> {
    const { file_path, file_size } = await this.#object('getFile', { file_id: fileId }, signal, { isWanted }).catch((error: unknown) => {
      if (error instanceof MailtrixError && error.code === 'channel_rejected') throw new MailtrixError('attachment_unavailable', 'the chat service did not give out the file');
      throw error;
    });
    if (typeof file_size === 'number' && file_size > maxBytes) throw new MailtrixError('message_too_large', 'the file is larger than allowed');
    if (typeof file_path !== 'string') throw unreadable();
    return fileOf(await callVendor(this.#deps, { url: `${TELEGRAM_API}/file/bot${this.#token.reveal()}/${file_path}`, method: 'GET', maxBytes, isWanted }, signal), maxBytes);
  }

  async #object(method: string, body: object, signal: AbortSignal, more: CallOptions = {}): Promise<Record<string, unknown>> {
    const result = await this.#call(method, body, signal, more);
    if (typeof result !== 'object' || result === null || Array.isArray(result)) throw unreadable();
    return result as Record<string, unknown>;
  }
  async #call(method: string, body: object, signal: AbortSignal, more: CallOptions = {}): Promise<unknown> {
    const response = await callVendor(this.#deps, { url: `${TELEGRAM_API}/bot${this.#token.reveal()}/${method}`, method: 'POST', json: body, ...more }, signal);
    if (response.status !== 200) throw refusalOf(response);
    const answer = objectOf(response);
    if (answer['ok'] !== true) throw unreadable();
    return answer['result'];
  }
}

const unreadable = () => new MailtrixError('protocol_error', 'Telegram sent an answer that cannot be read', { requestSent: true });

/** The text of the service is never repeated. */
function refusalOf(response: HttpResponse): MailtrixError {
  const { status } = response;
  if (status === 401 || status === 404) return new MailtrixError('auth_failed', 'Telegram does not accept the token of the bot', { requestSent: true });
  if (status === 409) return new MailtrixError('conflict', 'another program takes the messages of this bot', { requestSent: true });
  if (status === 429) return new MailtrixError('rate_limited', 'Telegram asks to wait', { requestSent: true, ...waitOf(response) });
  if (status >= 500) return new MailtrixError('network_error', 'Telegram does not work at the moment', { requestSent: true });
  return new MailtrixError('channel_rejected', 'Telegram refused the request', { requestSent: true });
}

function waitOf(response: HttpResponse): { retryAfterMs?: number } {
  try {
    const seconds = (objectOf(response)['parameters'] as { retry_after?: unknown } | undefined)?.retry_after;
    return typeof seconds === 'number' && seconds > 0 ? { retryAfterMs: Math.min(seconds * 1000, LIMITS.retryAfterCapMs) } : {};
  } catch {
    return {};
  }
}
