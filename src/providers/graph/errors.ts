import { MailtrixError } from '../../domain/errors.ts';
import { errorObject, UnexplainedRefusal, type ApiVendor } from '../api-client.ts';

const LIMITS_REACHED = /^(TooManyRequests|ApplicationThrottled|ActivityLimitReached|ErrorServerBusy|ErrorExceeded\w+)$/i;

/** Without it a message gets another id when it is moved. It applies per request. */
export const IMMUTABLE_IDS = 'IdType="ImmutableId"';

export const GRAPH: ApiVendor = {
  provider: 'outlook',
  headers: { prefer: IMMUTABLE_IDS },
  reasonOf(body) {
    const { code } = errorObject(body) ?? {};
    return typeof code === 'string' ? code : null;
  },
  forbidden(reason) {
    if (reason === null) return new UnexplainedRefusal('protocol_error', 'Microsoft Graph refused a request without a reason');
    if (LIMITS_REACHED.test(reason)) return new MailtrixError('rate_limited', 'Microsoft Graph asks to wait');
    return new MailtrixError('auth_failed', 'the login does not allow Mailtrix to read this mailbox');
  },
};
