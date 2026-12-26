import type { AccountState, ErrorCode } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { dueTime } from '../domain/deadline.ts';

export interface SyncStatus { state: AccountState; errorCode: string | null; failures: number; nextAttemptAt: number | null; lastSuccessAt: number | null; retryAfterUntil?: number | null }
/** `committed`: the cycle had stored something before it failed, so the backoff starts again at its first step. */
export interface SyncFailure { code: ErrorCode; uncodedLoginRefusal: boolean; retryAfterMs?: number | null; committed?: boolean }

/** Exponential backoff with full jitter. `random` is in [0, 1). */
export function backoffDelay(failures: number, random: number): number {
  return Math.floor(random * Math.min(LIMITS.backoffCapMs, LIMITS.backoffBaseMs * 2 ** Math.min(failures - 1, 20)));
}

export function statusAfterSuccess(now: number): SyncStatus {
  return { state: 'ok', errorCode: null, failures: 0, nextAttemptAt: null, lastSuccessAt: now };
}

/** Plan section 6.2. `auth_failed` and `credential_missing` have no next attempt: only the user can fix them. */
export function statusAfterFailure(previous: SyncStatus, failure: SyncFailure, now: number, random: number): SyncStatus {
  const { lastSuccessAt } = previous;
  const wasRefusedWithoutCode = previous.state === 'backoff' && previous.errorCode === 'auth_failed';
  const failures = failure.committed || (failure.uncodedLoginRefusal && !wasRefusedWithoutCode) ? 1 : previous.failures + 1;
  const final = failure.code === 'credential_missing' || (failure.code === 'auth_failed' && (!failure.uncodedLoginRefusal || failures >= LIMITS.uncodedLoginRefusals));
  if (final) return { state: failure.code as 'auth_failed' | 'credential_missing', errorCode: failure.code, failures, nextAttemptAt: null, lastSuccessAt };
  const retryAfterUntil = failure.retryAfterMs ? now + failure.retryAfterMs : null;
  return {
    state: failure.code === 'credential_unavailable' ? 'credential_unavailable' : 'backoff',
    errorCode: failure.code, failures, nextAttemptAt: Math.max(now + backoffDelay(failures, random), retryAfterUntil ?? 0), lastSuccessAt,
    ...(retryAfterUntil === null ? {} : { retryAfterUntil }),
  };
}

/** A backoff caused by the sleep says nothing. A time that the server asked for still counts, and so does the pause after a refused login. */
export function statusAfterWake(status: SyncStatus, now: number): SyncStatus {
  const { state, errorCode, retryAfterUntil } = status;
  if (state !== 'backoff' && state !== 'credential_unavailable') return status;
  if (errorCode === 'auth_failed' || errorCode === 'auth_temporarily_refused') return status;
  if (retryAfterUntil && dueTime(retryAfterUntil, now) > now) return { ...status, nextAttemptAt: retryAfterUntil };
  return { ...status, state: 'ok', errorCode: null, failures: 0, nextAttemptAt: null, retryAfterUntil: null };
}

/** States that end only through a new login or password, or `account resume`. */
export function needsUser(state: AccountState): boolean { return state === 'auth_failed' || state === 'credential_missing'; }
