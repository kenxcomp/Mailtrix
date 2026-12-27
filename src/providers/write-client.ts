import { matchVendorWrite, OWN_DRAFT_WRITES } from '../domain/contracts/vendor-requests.ts';
import { CERTAIN_REFUSALS, type WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Dispatch, HttpResponse } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { ApiRefusal, failureOf, type ApiDeps, type ApiVendor } from './api-client.ts';

const JSON_MAX_BYTES = 8 * 1024 * 1024;

export interface WriteRequest {
  method: 'POST' | 'PATCH'; url: string; body: string; contentType: 'application/json' | 'text/plain';
  headers?: Record<string, string>;
  /** Units of the vendor's quota. */
  cost?: number;
}
export type WriteClient = (request: WriteRequest, dispatch: Dispatch) => Promise<void>;

/**
 * Sends the requests of the frozen write list that the policy covers. Resolves on a complete 2xx. A complete refusal on
 * the list of certain ones and a request that was never written completely changed nothing; everything else is unclear
 * and is never sent again.
 */
export function createWriteClient(vendor: ApiVendor, policy: WritePolicy, { http, clock, tokens, signal, timeoutMs, pace }: ApiDeps): WriteClient {
  const send = async ({ method, url, body, contentType, headers = {}, cost = 1 }: WriteRequest, token: Secret, dispatch: Dispatch): Promise<HttpResponse> => {
    await pace?.(cost);
    await dispatch();
    try {
      return await http({
        url, method, body, headers: { accept: 'application/json', ...vendor.headers, ...headers, 'content-type': contentType, authorization: `Bearer ${token.reveal()}` },
        maxResponseBytes: JSON_MAX_BYTES, direct: false,
      }, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
    } catch (error) {
      if (error instanceof MailtrixError && error.requestSent === false) throw error;
      throw unclear();
    }
  };
  return async (request, dispatch) => {
    const match = matchVendorWrite(vendor.provider, request.method, request.url, policy);
    if (match === null || OWN_DRAFT_WRITES.has(match.kind)) throw new MailtrixError('write_not_allowed', 'the write policy of the account does not allow this request');
    const token = await tokens.get(signal);
    let response = await send(request, token, dispatch);
    if (response.status === 401) response = await send(request, await tokens.replace(token, signal), dispatch);
    if (response.status >= 200 && response.status < 300) return;
    if (!CERTAIN_REFUSALS.has(response.status)) throw unclear();
    throw failureOf(vendor, response, clock.now());
  };
}

export const isRefused = (error: unknown, status: number): boolean => error instanceof ApiRefusal && error.status === status;
const unclear = () => new MailtrixError('outcome_unknown', 'the mail service may have made the change');
