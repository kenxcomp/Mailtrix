import { matchChatRequest, type ChatRequestKind } from '../domain/contracts/vendor-requests.ts';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../domain/ports.ts';
import { ask } from '../providers/ask.ts';
import { BotChanged } from './inbound.ts';
import type { SendOutcome, StillWanted } from './transport.ts';

/** Enough for 20 messages of a poll with all their fields. */
const ANSWER_MAX_BYTES = 4 * 1024 * 1024;

export interface CallDeps { http: HttpTransport; timeoutMs: number }
export type VendorCall = Pick<HttpRequest, 'url' | 'method'> & { json?: object; headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number; isWanted?: StillWanted };

/** They carry text to a chat or a file out of one. The others serve the bot itself. */
const PROTECTED: ReadonlySet<ChatRequestKind> = new Set<ChatRequestKind>(['telegram.sendMessage', 'telegram.getFile', 'telegram.file', 'feishu.send', 'feishu.resource']);
/** Nobody may have it any more, so the request was not made. `refused` as for `BotChanged`. */
class Unwanted extends MailtrixError {
  readonly refused: ErrorCode | null;
  constructor(refused: ErrorCode | null = null) { super('conflict', 'this is not wanted any more'); this.refused = refused; }
}
/** For the end of a repeated request: if it was stopped, the first one was made all the same and needs its row in the log. */
export function afterRefusal(error: unknown, refused: ErrorCode): unknown {
  if (error instanceof BotChanged) return new BotChanged(refused);
  return error instanceof Unwanted ? new Unwanted(refused) : error;
}

/**
 * One request of the frozen list. A Telegram address holds the token, so no error may repeat it: those of the transport never do.
 * Permission is asked here and nowhere earlier, because a token, a pause or another request can take time before each attempt.
 */
export async function callVendor({ http, timeoutMs }: CallDeps, call: VendorCall, signal: AbortSignal): Promise<HttpResponse> {
  const kind = matchChatRequest(call.method, call.url);
  if (kind === null || (PROTECTED.has(kind) && !call.isWanted)) throw new MailtrixError('protocol_error', 'this request to the chat service is not allowed');
  // Nothing may wait between this and the request.
  if (call.isWanted && !call.isWanted()) throw new Unwanted();
  return ask(http, {
    url: call.url, method: call.method, headers: { ...(call.json ? { 'content-type': 'application/json; charset=utf-8' } : {}), ...call.headers }, direct: false,
    ...(call.json ? { body: JSON.stringify(call.json) } : {}), maxResponseBytes: call.maxBytes ?? ANSWER_MAX_BYTES, ...(call.maxBytes === undefined ? {} : { onLimit: 'truncate' as const }),
  }, signal, call.timeoutMs ?? timeoutMs);
}

/** The JSON object of an answer. */
export function objectOf(response: HttpResponse): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(response.body);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* The same as below. */ }
  throw new MailtrixError('protocol_error', 'the chat service sent an answer that cannot be read', { requestSent: true });
}

/** What the end of a request says about a message. `refusals` mean that the service has not taken it. */
export function outcomeOfFailure(error: unknown, refusals: ReadonlySet<ErrorCode>): SendOutcome {
  if (!(error instanceof MailtrixError) || error instanceof BotChanged) throw error;
  if (error instanceof Unwanted) return { kind: 'unwanted', ...(error.refused === null ? {} : { refused: error.refused }) };
  if (error.code === 'rate_limited') return { kind: 'retry', code: error.code, retryAfterMs: error.retryAfterMs };
  if (refusals.has(error.code)) return { kind: 'rejected', code: error.code };
  return error.requestSent === false ? { kind: 'retry', code: error.code, retryAfterMs: null } : { kind: 'unknown', code: error.code };
}
/** The bytes of a file. */
export function fileOf(response: HttpResponse, maxBytes: number): Uint8Array {
  if (response.status !== 200) throw new MailtrixError(response.status === 429 || response.status >= 500 ? 'network_error' : 'attachment_unavailable', 'the chat service did not give out the file');
  const { bytes = new Uint8Array(), truncated } = response;
  if (truncated || bytes.length > maxBytes) throw new MailtrixError('message_too_large', 'the file is larger than allowed');
  return bytes;
}
