import type { ErrorCode } from './contracts/enums.ts';

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'network_error', 'timeout', 'tls_error', 'starttls_unavailable', 'protocol_error',
  'auth_temporarily_refused', 'credential_unavailable', 'llm_unavailable',
]);

/**
 * The only error that crosses a module boundary. `message` is always safe to log and show.
 * Never pass a library error, server text or request data, and never set `cause`.
 */
export class MailtrixError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  constructor(code: ErrorCode, safeMessage: string = code) {
    super(safeMessage);
    this.name = 'MailtrixError';
    this.code = code;
    this.retryable = RETRYABLE.has(code);
  }
  get safeMessage(): string { return this.message; }
}

export function notImplemented(what: string): never {
  throw new MailtrixError('not_implemented', `not implemented: ${what}`);
}
