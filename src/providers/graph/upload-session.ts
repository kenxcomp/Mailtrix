import { z } from 'zod';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { isGraphUploadAddress } from '../../domain/contracts/vendor-requests.ts';
import { CERTAIN_REFUSALS } from '../../domain/contracts/writes.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Dispatch, HttpResponse } from '../../domain/ports.ts';
import { ApiRefusal, failureOf, type ApiDeps } from '../api-client.ts';
import { transferTime } from '../transfer-time.ts';
import { UnclearAnswer } from '../write-client.ts';
import { GRAPH } from './errors.ts';

const session = z.object({ uploadUrl: z.string() });

/**
 * Sends the pieces of a file to the address that Graph has named and returns the id of the attachment. The address holds
 * the permission: it is a secret, gets no login, and no error here may repeat it.
 */
export async function uploadPieces({ http, clock, signal, timeoutMs }: ApiDeps, opened: HttpResponse, bytes: Uint8Array, gate: Dispatch): Promise<string> {
  const address = addressIn(opened.body);
  let last: HttpResponse | null = null;
  for (let start = 0; start < bytes.byteLength; start += LIMITS.graphUploadPieceBytes) {
    const piece = bytes.subarray(start, start + LIMITS.graphUploadPieceBytes);
    await gate();
    try {
      last = await http({
        url: address, method: 'PUT', body: piece, maxResponseBytes: 1024 * 1024, direct: false,
        headers: { accept: 'application/json', 'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${start + piece.byteLength - 1}/${bytes.byteLength}` },
      }, AbortSignal.any([signal, AbortSignal.timeout(transferTime(piece.byteLength, timeoutMs))]));
    } catch {
      throw signal.aborted ? new UnclearAnswer('timeout', 'the upload of a file was stopped') : new UnclearAnswer('network_error', 'a file could not be uploaded completely');
    }
    if (last.status < 200 || last.status >= 300) throw refusal(last, clock.now());
  }
  const id = attachmentIn(last?.headers['location']);
  if (id === null) throw new UnclearAnswer('protocol_error', 'Microsoft Graph did not say which attachment an upload became');
  return id;
}

/** A refusal here is about the upload address and says nothing about the login of the account. */
function refusal(response: HttpResponse, now: Date): MailtrixError {
  if (response.status === 401 || response.status === 403) return new ApiRefusal(response.status, null);
  return CERTAIN_REFUSALS.has(response.status) ? failureOf(GRAPH, response, now) : new UnclearAnswer('network_error', 'a file could not be uploaded completely');
}

function addressIn(body: string): string {
  let value: unknown;
  try { value = JSON.parse(body); } catch { value = null; }
  const { data } = session.safeParse(value);
  if (!data || !isGraphUploadAddress(data.uploadUrl)) throw new MailtrixError('protocol_error', 'Microsoft Graph named an upload address that Mailtrix does not use');
  return data.uploadUrl;
}

/** The last piece is answered with the address of the new attachment. */
function attachmentIn(location: string | undefined): string | null {
  if (location === undefined || !URL.canParse(location)) return null;
  const match = /\/attachments(?:\('([^/']+)'\)|\/([^/]+))$/i.exec(new URL(location).pathname);
  try { return match ? decodeURIComponent(match[1] ?? match[2]!) : null; } catch { return null; }
}
