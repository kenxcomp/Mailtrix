import type { ErrorCode } from './contracts/enums.ts';
import type { ApprovalRefusal } from './contracts/writes.ts';

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'network_error', 'timeout', 'tls_error', 'starttls_unavailable', 'protocol_error',
  'auth_temporarily_refused', 'credential_unavailable', 'llm_unavailable', 'rate_limited', 'kenotex_unavailable',
]);

export interface ErrorDetails {
  /** How long the server asked to wait. */
  retryAfterMs?: number;
  /** Whether the request had been written completely, so the server may have acted on it. */
  requestSent?: boolean;
  /** Set exactly for `approval_invalid`. */
  refusal?: ApprovalRefusal;
}

/**
 * The only error that crosses a module boundary. `message` is always safe to log and show.
 * Never pass a library error, server text or request data, and never set `cause`.
 */
export class MailtrixError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly requestSent: boolean | null;
  readonly refusal: ApprovalRefusal | null;
  constructor(code: ErrorCode, safeMessage: string = code, details: ErrorDetails = {}) {
    super(safeMessage);
    this.name = 'MailtrixError';
    this.code = code;
    this.retryable = RETRYABLE.has(code);
    this.retryAfterMs = details.retryAfterMs ?? null;
    this.requestSent = details.requestSent ?? null;
    this.refusal = details.refusal ?? null;
  }
  get safeMessage(): string { return this.message; }
}

export function notImplemented(what: string): never {
  throw new MailtrixError('not_implemented', `not implemented: ${what}`);
}
