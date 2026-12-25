import type { ErrorCode } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import { isBusy } from '../storage/transaction.ts';

export interface SafeError { code: ErrorCode | 'internal_error'; message: string }

/** What may be shown of any error. Text of errors that are not our own can contain data, so it is dropped. */
export function toSafeResult(error: unknown): SafeError {
  if (error instanceof MailtrixError) return { code: error.code, message: error.safeMessage };
  if (isBusy(error)) return { code: 'conflict', message: 'the database is busy, try again' };
  const { code } = (error ?? {}) as { code?: unknown };
  // A code such as ENOSPC or ERR_SQLITE_ERROR is a constant and helps to find the cause.
  return { code: 'internal_error', message: typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(code) ? `unexpected error (${code})` : 'unexpected error' };
}
