import { matchVendorWrite, OWN_DRAFT_WRITES } from '../domain/contracts/vendor-requests.ts';
import { CERTAIN_REFUSALS, type WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Dispatch, HttpResponse } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { ApiRefusal, failureOf, type ApiDeps, type ApiVendor } from './api-client.ts';
import { transferTime } from './transfer-time.ts';

const JSON_MAX_BYTES = 8 * 1024 * 1024;

export interface WriteRequest {
  method: 'POST' | 'PATCH' | 'DELETE'; url: string; body?: string | Uint8Array; contentType?: string;
  headers?: Record<string, string>;
  /** Units of the vendor's quota. */
  cost?: number;
  /** What an unclear answer means. A request that only prepares a message has sent nothing, whatever became of it. */
  unclear?: 'outcome_unknown' | 'network_error';
}
/** `gate` runs before each try, after the token and the pacing. What it throws stops the request. */
export type WriteClient = (request: WriteRequest, gate: Dispatch) => Promise<HttpResponse>;

/**
 * Sends the requests of the frozen write list that the policy covers. Resolves on a complete 2xx. A complete refusal on
 * the list of certain ones and a request that was never written completely changed nothing; everything else is unclear
 * and is never sent again. `ownDrafts` are the messages that this writer has made: only they may get files, be sent or be deleted.
 */
export function createWriteClient(vendor: ApiVendor, policy: WritePolicy, { http, clock, tokens, signal, timeoutMs, pace }: ApiDeps, ownDrafts: ReadonlySet<string> = new Set()): WriteClient {
  const send = async ({ method, url, body, contentType, headers = {}, cost = 1, unclear = 'outcome_unknown' }: WriteRequest, token: Secret, gate: Dispatch): Promise<HttpResponse> => {
    await pace?.(cost);
    await gate();
    try {
      return await http({
        url, method, ...(body === undefined ? {} : { body }),
        headers: { accept: 'application/json', ...vendor.headers, ...headers, ...(contentType === undefined ? {} : { 'content-type': contentType }), authorization: `Bearer ${token.reveal()}` },
        maxResponseBytes: JSON_MAX_BYTES, direct: false,
      }, AbortSignal.any([signal, AbortSignal.timeout(transferTime(Buffer.byteLength(body ?? ''), timeoutMs))]));
    } catch (error) {
      if (error instanceof MailtrixError && error.requestSent === false) throw error;
      throw unclear === 'network_error' && signal.aborted ? new UnclearAnswer('timeout', 'the message was stopped while it was prepared') : unclearAnswer(unclear);
    }
  };
  return async (request, gate) => {
    const match = matchVendorWrite(vendor.provider, request.method, request.url, policy);
    if (match === null || (OWN_DRAFT_WRITES.has(match.kind) && !ownDrafts.has(match.id ?? ''))) throw new MailtrixError('write_not_allowed', 'the write policy of the account does not allow this request');
    const token = await tokens.get(signal);
    let response = await send(request, token, gate);
    if (response.status === 401) response = await send(request, await tokens.replace(token, signal), gate);
    if (response.status >= 200 && response.status < 300) return response;
    if (!CERTAIN_REFUSALS.has(response.status)) throw unclearAnswer(request.unclear ?? 'outcome_unknown');
    throw failureOf(vendor, response, clock.now());
  };
}

/** The request may have been carried out. */
export class UnclearAnswer extends MailtrixError {}

export const isRefused = (error: unknown, status: number): boolean => error instanceof ApiRefusal && error.status === status;
const unclearAnswer = (code: 'outcome_unknown' | 'network_error') =>
  new UnclearAnswer(code, code === 'outcome_unknown' ? 'the mail service may have made the change' : 'the mail service gave no clear answer while the message was prepared');
