import { MailtrixError } from '../domain/errors.ts';
import type { HttpResponse } from '../domain/ports.ts';
import { retryAfterMs } from '../providers/retry-after.ts';

/** Only these names of vendor errors are ever shown. */
const KNOWN = new Set([
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'interaction_required', 'consent_required', 'login_required',
  'access_denied', 'admin_policy_enforced', 'org_internal', 'deleted_client', 'invalid_tenant', 'authorization_declined', 'bad_verification_code', 'expired_token',
]);

/** The login service refused for good. Repeating the same request cannot help. */
export class OAuthRefusal extends MailtrixError {
  readonly reason: string;
  constructor(reason: string) {
    super('auth_failed', `the login service refused the request${KNOWN.has(reason) ? ` (${reason})` : ''}`);
    this.reason = reason;
  }
}

/** What an answer other than 2xx means (plan 2, section 6.3). */
export function oauthFailure(response: HttpResponse, now: Date): MailtrixError {
  const { status } = response;
  const wait = retryAfterMs(response.headers['retry-after'], now);
  const details = wait === null ? {} : { retryAfterMs: wait };
  if (status === 429) return new MailtrixError('rate_limited', 'the login service asks to wait', details);
  if (status === 408) return new MailtrixError('timeout', 'the login service did not answer in time', details);
  if (status >= 500) return new MailtrixError('network_error', 'the login service is not available', details);
  const reason = errorName(response.body);
  if (status >= 400 && reason !== null) {
    return reason === 'temporarily_unavailable' ? new MailtrixError('network_error', 'the login service is not available', details) : new OAuthRefusal(reason);
  }
  return new MailtrixError('protocol_error', 'the login service gave an unexpected answer', details);
}

function errorName(body: string): string | null {
  try {
    const { error } = JSON.parse(body) as { error?: unknown };
    return typeof error === 'string' && error !== '' ? error : null;
  } catch {
    return null;
  }
}
