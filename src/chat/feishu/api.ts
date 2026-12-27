import type { ErrorCode } from '../../domain/contracts/enums.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { HttpResponse } from '../../domain/ports.ts';
import { retryAfterMs } from '../../providers/retry-after.ts';
import type { ChatFile, ChatIdentity, ChatMessage, SendOutcome, StillWanted } from '../transport.ts';
import { afterRefusal, callVendor, fileOf, objectOf, outcomeOfFailure, type VendorCall } from '../vendor-call.ts';
import { feishuPost } from './post.ts';
import { FeishuToken, type FeishuDeps } from './token.ts';

const REFUSALS: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['auth_failed', 'channel_rejected']);
/** The answers that call a token invalid or over. */
const SPENT: ReadonlySet<unknown> = new Set([99991661, 99991663, 99991664, 99991668, 99991671]);
/** Too many requests: of the platform, and for one chat. */
const TOO_MANY: ReadonlySet<unknown> = new Set([99991400, 230020, 11232]);

/** The requests of one app, each with a token that is renewed once if the service does not take it. */
export class FeishuApi {
  readonly #deps: FeishuDeps;
  readonly #token: FeishuToken;
  constructor(deps: FeishuDeps) { this.#deps = deps; this.#token = new FeishuToken(deps); }

  async getBot(signal: AbortSignal): Promise<ChatIdentity> {
    const { bot } = objectOf(await this.#call({ url: `${this.#deps.origin}/open-apis/bot/v3/info`, method: 'GET' }, signal)) as { bot?: { app_name?: unknown; open_id?: unknown } };
    if (typeof bot?.open_id !== 'string' || !/^ou_[A-Za-z0-9]{1,100}$/.test(bot.open_id)) throw new MailtrixError('protocol_error', 'Feishu sent an answer that cannot be read');
    return { externalId: bot.open_id, name: typeof bot.app_name === 'string' && bot.app_name !== '' ? bot.app_name : bot.open_id };
  }
  /** The service shows only one message for the same `uuid` within an hour. */
  async send(chatId: string, message: ChatMessage, uuid: string, signal: AbortSignal, isWanted: StillWanted): Promise<SendOutcome> {
    try {
      await this.#call({ url: `${this.#deps.origin}/open-apis/im/v1/messages?receive_id_type=chat_id`, method: 'POST', json: { receive_id: chatId, msg_type: 'post', content: feishuPost(message), uuid }, isWanted }, signal);
      return { kind: 'sent' };
    } catch (error) {
      return outcomeOfFailure(error, REFUSALS);
    }
  }
  async download(file: ChatFile, maxBytes: number, signal: AbortSignal, isWanted: StillWanted): Promise<Uint8Array> {
    const url = `${this.#deps.origin}/open-apis/im/v1/messages/${encodeURIComponent(file.messageId)}/resources/${encodeURIComponent(file.id)}?type=${file.kind === 'photo' ? 'image' : 'file'}`;
    return fileOf(await this.#call({ url, method: 'GET', maxBytes, isWanted }, signal), maxBytes);
  }

  async #call(call: VendorCall, signal: AbortSignal): Promise<HttpResponse> {
    let token = await this.#token.get(signal);
    for (let attempt = 1; ; attempt += 1) {
      const response = await callVendor(this.#deps, { ...call, headers: { authorization: `Bearer ${token}` } }, signal)
        .catch((error: unknown) => { throw attempt > 1 ? afterRefusal(error, 'auth_failed') : error; });
      const refusal = refusalOf(response, call.maxBytes !== undefined, this.#deps.clock.now());
      if (refusal === null) return response;
      if (refusal !== 'spent') throw refusal;
      if (attempt > 1) throw new MailtrixError('auth_failed', 'Feishu does not accept its own token', { requestSent: true });
      token = await this.#token.get(signal, token);
    }
  }
}

/** Null for a success. The text of the service is never repeated. */
function refusalOf(response: HttpResponse, isFile: boolean, now: Date): MailtrixError | 'spent' | null {
  const { status } = response;
  if (isFile && status === 200) return null;
  const code = codeOf(response);
  if (status === 200 && code === 0) return null;
  if (SPENT.has(code)) return 'spent';
  if (status === 429 || TOO_MANY.has(code)) {
    const wait = retryAfterMs(response.headers['x-ogw-ratelimit-reset'] ?? response.headers['retry-after'], now);
    return new MailtrixError('rate_limited', 'Feishu asks to wait', { requestSent: true, ...(wait === null ? {} : { retryAfterMs: wait }) });
  }
  if (status >= 500 || code === null) return new MailtrixError(status >= 500 ? 'network_error' : 'protocol_error', 'Feishu gave no clear answer', { requestSent: true });
  if (status === 401) return new MailtrixError('auth_failed', 'Feishu does not accept the app', { requestSent: true });
  return new MailtrixError(isFile ? 'attachment_unavailable' : 'channel_rejected', 'Feishu refused the request', { requestSent: true });
}
function codeOf(response: HttpResponse): number | null {
  try { const { code } = objectOf(response); return typeof code === 'number' ? code : null; } catch { return null; }
}
