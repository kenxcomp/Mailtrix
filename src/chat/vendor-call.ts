import { matchChatRequest } from '../domain/contracts/vendor-requests.ts';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../domain/ports.ts';
import { ask } from '../providers/ask.ts';
import type { SendOutcome } from './transport.ts';

/** Enough for 20 messages of a poll with all their fields. */
const ANSWER_MAX_BYTES = 4 * 1024 * 1024;

export interface CallDeps { http: HttpTransport; timeoutMs: number }
export type VendorCall = Pick<HttpRequest, 'url' | 'method'> & { json?: object; headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number };

/** One request of the frozen list. A Telegram address holds the token, so no error may repeat it: those of the transport never do. */
export async function callVendor({ http, timeoutMs }: CallDeps, call: VendorCall, signal: AbortSignal): Promise<HttpResponse> {
  if (matchChatRequest(call.method, call.url) === null) throw new MailtrixError('protocol_error', 'this request to the chat service is not allowed');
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
  if (!(error instanceof MailtrixError)) throw error;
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
