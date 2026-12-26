import { MailtrixError } from '../../domain/errors.ts';
import { errorObject, UnexplainedRefusal, type ApiVendor } from '../api-client.ts';

const LIMITS_REACHED = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded', 'RATE_LIMIT_EXCEEDED']);

export const GMAIL: ApiVendor = {
  provider: 'gmail',
  headers: {},
  reasonOf(body) {
    const { errors, details, status } = errorObject(body) ?? {};
    // The older `errors` list and the newer `details` list name the same thing.
    for (const list of [errors, details]) {
      if (!Array.isArray(list)) continue;
      const reason = (list as { reason?: unknown }[]).map((entry) => entry?.reason).find((value) => typeof value === 'string');
      if (reason !== undefined) return reason as string;
    }
    return typeof status === 'string' ? status : null;
  },
  forbidden(reason) {
    if (reason === null) return new UnexplainedRefusal('protocol_error', 'Gmail refused a request without a reason');
    if (LIMITS_REACHED.has(reason)) return new MailtrixError('rate_limited', 'Gmail asks to wait');
    if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED') return new MailtrixError('auth_failed', 'the Gmail API is not enabled in the project of this client id');
    return new MailtrixError('auth_failed', 'the login does not allow Mailtrix to read this Gmail account');
  },
};
