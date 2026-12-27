import type { z } from 'zod';
import type { OAuthProviderKind } from '../domain/contracts/enums.ts';
import { matchVendorRequest } from '../domain/contracts/vendor-requests.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccessTokens, Clock, HttpResponse, HttpTransport } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { ask } from './ask.ts';
import { UncodedLoginRefusal } from './imap/errors.ts';
import { retryAfterMs } from './retry-after.ts';

const JSON_MAX_BYTES = 8 * 1024 * 1024;

/** What the shared client has to know about one vendor. */
export interface ApiVendor {
  provider: OAuthProviderKind;
  /** Sent with every request. */
  headers: Record<string, string>;
  /** The machine-readable reason in an error body, or null. Used for decisions only, never shown. */
  reasonOf(body: string): string | null;
  /** A 403 with this reason. */
  forbidden(reason: string | null): MailtrixError;
}
export interface ApiDeps {
  http: HttpTransport; clock: Clock; tokens: AccessTokens;
  /** Ends every request. */
  signal: AbortSignal;
  /** Real time that one request may take. */
  timeoutMs: number;
  /** Waits before a request until its cost fits the vendor's limit. */
  pace?: (cost: number) => Promise<void>;
}
export interface ApiOptions { maxBytes?: number; truncate?: boolean; cost?: number; headers?: Record<string, string> }
export interface ApiClient {
  get(url: string, options?: ApiOptions): Promise<HttpResponse>;
  json<T>(url: string, schema: z.ZodType<T>, options?: ApiOptions): Promise<{ data: T; response: HttpResponse }>;
}

/** A definite answer that depends on the request, such as 404. The session decides what it means. */
export class ApiRefusal extends MailtrixError {
  readonly status: number;
  readonly reason: string | null;
  constructor(status: number, reason: string | null) {
    super(status === 413 ? 'message_too_large' : 'protocol_error', `the mail service refused a request with status ${status}`);
    this.status = status;
    this.reason = reason;
  }
}

/** A 403 without a reason. It concerns the login and not one message, but it is no proof that the login is invalid. */
export class UnexplainedRefusal extends MailtrixError {}

/** Read-only and bound to one origin: a request that is not on the frozen list is never sent and gets no token. */
export function createApiClient(vendor: ApiVendor, { http, clock, tokens, signal, timeoutMs, pace }: ApiDeps): ApiClient {
  const send = async (url: string, token: Secret, { maxBytes = JSON_MAX_BYTES, truncate = false, cost = 1, headers = {} }: ApiOptions): Promise<HttpResponse> => {
    await pace?.(cost);
    return ask(http, {
      url, method: 'GET', headers: { accept: 'application/json', ...vendor.headers, ...headers, authorization: `Bearer ${token.reveal()}` },
      maxResponseBytes: maxBytes, direct: false, ...(truncate ? { onLimit: 'truncate' as const } : {}),
    }, signal, timeoutMs);
  };
  const get = async (url: string, options: ApiOptions = {}): Promise<HttpResponse> => {
    if (matchVendorRequest(vendor.provider, 'GET', url) === null) throw new MailtrixError('protocol_error', 'the mail service named an address that Mailtrix does not use');
    let token = await tokens.get(signal);
    let response = await send(url, token, options);
    if (response.status === 401) {
      token = await tokens.replace(token, signal);
      response = await send(url, token, options);
    }
    if (response.status >= 200 && response.status < 300) return response;
    throw failureOf(vendor, response, clock.now());
  };
  return {
    get,
    async json(url, schema, options) {
      const response = await get(url, options);
      let value: unknown;
      try { value = JSON.parse(response.body); } catch { value = undefined; }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new MailtrixError('protocol_error', 'the mail service gave an unexpected answer');
      return { data: parsed.data, response };
    },
  };
}

/** What a complete answer other than 2xx means. */
export function failureOf(vendor: ApiVendor, response: HttpResponse, now: Date): MailtrixError {
  const { status } = response;
  const wait = retryAfterMs(response.headers['retry-after'], now);
  const details = wait === null ? {} : { retryAfterMs: wait };
  // The token was just renewed. As with a login without a reason, one is retried and several in a row count as final.
  if (status === 401) return new UncodedLoginRefusal();
  if (status === 429) return new MailtrixError('rate_limited', 'the mail service asks to wait', details);
  if (status === 408) return new MailtrixError('timeout', 'the mail service did not answer in time', details);
  if (status >= 500) return new MailtrixError('network_error', 'the mail service is not available', details);
  const reason = vendor.reasonOf(response.body);
  if (status !== 403) return new ApiRefusal(status, reason);
  const refusal = vendor.forbidden(reason);
  return refusal.code === 'rate_limited' ? new MailtrixError('rate_limited', refusal.message, details) : refusal;
}

/** When the vendor answered, by its own clock if it says so. */
export function serverTime({ headers }: HttpResponse, clock: Clock): Date {
  const at = Date.parse(headers['date'] ?? '');
  return Number.isNaN(at) ? clock.now() : new Date(at);
}

/** `value.error` of a JSON error answer. */
export function errorObject(body: string): Record<string, unknown> | null {
  try {
    const { error } = JSON.parse(body) as { error?: unknown };
    return typeof error === 'object' && error !== null ? error as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
