import type { ErrorCode } from '../../domain/contracts/enums.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { HttpRequest, HttpResponse } from '../../domain/ports.ts';
import type { ChannelSettings, NotificationPayload } from '../../domain/types.ts';
import { retryAfterMs } from '../../providers/retry-after.ts';

/** How one request to an outbound channel ended. The adapter knows, and nobody else has to guess from a timeout. */
export type Outcome =
  | { kind: 'sent' }
  /** The request was written completely, but no answer came. It may have been delivered, so it is not repeated. */
  | { kind: 'unknown' }
  | { kind: 'retry'; code: ErrorCode; retryAfterMs: number | null }
  | { kind: 'rejected' };

/** One service. `S` is the secret in its bundle. */
export interface ChannelAdapter<S> {
  /** `at` is the time of this attempt. */
  request(message: NotificationPayload, secret: S, settings: ChannelSettings, at: Date): HttpRequest;
  /** Whether a 2xx answer means that the service took the message. */
  accepted(response: HttpResponse): boolean;
  /** Where a service names its waiting time in the body. */
  askedWaitMs?(response: HttpResponse): number | null;
}

/** What is known of an answer before its body. */
export type Head = Pick<HttpResponse, 'status' | 'headers'>;

export const ANSWER_MAX_BYTES = 64 * 1024;

export function outcomeOf(response: HttpResponse, adapter: Pick<ChannelAdapter<never>, 'accepted' | 'askedWaitMs'>, now: Date): Outcome {
  const { status } = response;
  if (status >= 200 && status < 300) return adapter.accepted(response) ? { kind: 'sent' } : { kind: 'rejected' };
  if (status === 429) return { kind: 'retry', code: 'rate_limited', retryAfterMs: longest(retryAfterMs(response.headers['retry-after'], now), adapter.askedWaitMs?.(response) ?? null) };
  if (status >= 500) return { kind: 'retry', code: 'network_error', retryAfterMs: null };
  return { kind: 'rejected' };
}

/**
 * The request got no complete answer. A status that arrived still tells how it ended, except for a 2xx of a service that
 * names its result in the body: without that it counts as no answer.
 */
export function outcomeOfError(error: unknown, head: Head | null, adapter: Pick<ChannelAdapter<never>, 'accepted'>, now: Date): Outcome {
  if (!(error instanceof MailtrixError)) throw error;
  if (head) {
    const outcome = outcomeOf({ ...head, body: '' }, adapter, now);
    if (outcome.kind === 'sent' || head.status < 200 || head.status >= 300) return outcome;
  }
  if (error.code === 'channel_rejected' || error.code === 'invalid_input') return { kind: 'rejected' };
  if (error.code === 'timeout' && error.requestSent) return { kind: 'unknown' };
  return { kind: 'retry', code: error.code, retryAfterMs: null };
}

/** The JSON object in an answer, or an empty one. */
export function bodyOf(response: HttpResponse): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(response.body);
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const longest = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
