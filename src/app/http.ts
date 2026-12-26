import { lookup as systemLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { MailtrixError } from '../domain/errors.ts';
import type { HttpRequest, HttpResponse, HttpTransport } from '../domain/ports.ts';
import { guardedLookup, isPublicAddress, literalAddress } from './address-guard.ts';

export interface HttpTransportOptions {
  /** Name resolution. Defaults to `dns.lookup`. A `guard` checks every address it returns. */
  lookup?: LookupFunction;
}

/**
 * Plain `node:http` instead of `fetch`: it never follows a redirect, and an own agent guarantees that a
 * loopback request ignores proxy settings (`NODE_USE_ENV_PROXY` changes only the global agents).
 */
export function createHttpTransport({ lookup = systemLookup as LookupFunction }: HttpTransportOptions = {}): HttpTransport {
  return (request, signal) => new Promise<HttpResponse>((resolve, reject) => {
    let sent = false;
    let refused = false;
    let call: http.ClientRequest | null = null;
    const fail = (code: 'network_error' | 'timeout' | 'protocol_error' | 'channel_rejected' | 'invalid_input', message: string) => {
      reject(new MailtrixError(code, message, { requestSent: sent }));
      call?.destroy();
    };
    // The library error is dropped: it can carry request data.
    const onError = () => {
      if (refused) fail('channel_rejected', 'the address is not public');
      else if (signal.aborted) fail('timeout', 'the request was stopped');
      else fail('network_error', 'the connection failed');
    };
    try {
      const url = new URL(request.url);
      const literal = literalAddress(url);
      // Node does not ask the lookup for a literal address.
      if (request.guard && literal !== null && !isPublicAddress(literal, false)) { refused = true; onError(); return; }
      const resolver = request.guard ? guardedLookup(lookup, () => { refused = true; }) : lookup;
      call = (url.protocol === 'https:' ? https : http).request(url, requestOptions(request, url, resolver, signal), (response) => {
        const head = { status: response.statusCode ?? 0, headers: flatten(response.headers) };
        request.progress?.answered(head);
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = (truncated: boolean) => {
          const bytes = Buffer.concat(chunks);
          resolve({ ...head, body: bytes.toString('utf8'), bytes, ...(truncated ? { truncated } : {}) });
        };
        response.on('data', (chunk: Buffer) => {
          const room = request.maxResponseBytes - size;
          size += chunk.length;
          if (size <= request.maxResponseBytes) { chunks.push(chunk); return; }
          if (request.onLimit !== 'truncate') { fail('protocol_error', 'the answer is larger than allowed'); return; }
          if (room > 0) chunks.push(chunk.subarray(0, room));
          finish(true);
          call?.destroy();
        });
        response.on('error', onError);
        response.on('end', () => { if (response.complete) finish(false); else onError(); });
      });
      // Every byte of the request went to the system, so the server may act on it whatever happens next.
      call.on('finish', () => { sent = true; request.progress?.written(); });
      call.on('error', onError);
      call.end(request.body);
    } catch {
      // Node refuses the address or a header before it connects.
      fail('invalid_input', 'the request cannot be sent');
    }
  });
}

function requestOptions(request: HttpRequest, url: URL, lookup: LookupFunction, signal: AbortSignal): https.RequestOptions {
  const secure = url.protocol === 'https:';
  const direct = request.direct || request.guard !== undefined;
  const agent = !direct ? undefined : secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
  return {
    method: request.method, headers: { ...request.headers, ...(request.body === undefined ? {} : { 'content-length': Buffer.byteLength(request.body) }) },
    signal, lookup, ...(agent ? { agent } : {}), ...(secure ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : {}),
  };
}

function flatten(all: http.IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(all)) if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
  return headers;
}
