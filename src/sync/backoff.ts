import type { AccountState, ErrorCode } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';

export interface SyncStatus { state: AccountState; errorCode: string | null; failures: number; nextAttemptAt: number | null; lastSuccessAt: number | null }

/** Exponential backoff with full jitter. `random` is in [0, 1). */
export function backoffDelay(failures: number, random: number): number {
  return Math.floor(random * Math.min(LIMITS.backoffCapMs, LIMITS.backoffBaseMs * 2 ** Math.min(failures - 1, 20)));
}

export function statusAfterSuccess(now: number): SyncStatus {
  return { state: 'ok', errorCode: null, failures: 0, nextAttemptAt: null, lastSuccessAt: now };
}

/** Plan section 6.2. `auth_failed` and `credential_missing` have no next attempt: only the user can fix them. */
export function statusAfterFailure(previous: SyncStatus, failure: { code: ErrorCode; uncodedLoginRefusal: boolean }, now: number, random: number): SyncStatus {
  const { lastSuccessAt } = previous;
  const wasRefusedWithoutCode = previous.state === 'backoff' && previous.errorCode === 'auth_failed';
  const failures = failure.uncodedLoginRefusal && !wasRefusedWithoutCode ? 1 : previous.failures + 1;
  const final = failure.code === 'credential_missing' || (failure.code === 'auth_failed' && (!failure.uncodedLoginRefusal || failures >= LIMITS.uncodedLoginRefusals));
  if (final) return { state: failure.code as 'auth_failed' | 'credential_missing', errorCode: failure.code, failures, nextAttemptAt: null, lastSuccessAt };
  return {
    state: failure.code === 'credential_unavailable' ? 'credential_unavailable' : 'backoff',
    errorCode: failure.code, failures, nextAttemptAt: now + backoffDelay(failures, random), lastSuccessAt,
  };
}

/** States that end only through `account set-password` or `account resume`. */
export function needsUser(state: AccountState): boolean { return state === 'auth_failed' || state === 'credential_missing'; }
