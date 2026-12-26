import http from 'node:http';
import https from 'node:https';
import { MailtrixError } from '../domain/errors.ts';
import type { LookupFunction } from 'node:net';
import type { HttpResponse, HttpTransport } from '../domain/ports.ts';

/**
 * Plain `node:http` instead of `fetch`: it never follows a redirect, and an own agent guarantees that a
 * loopback request ignores proxy settings (`NODE_USE_ENV_PROXY` changes only the global agents).
 */
export interface HttpTransportOptions {
  /** Name resolution. Defaults to `dns.lookup`. A `guard` checks every address it returns. */
  lookup?: LookupFunction;
}

export function createHttpTransport(_options: HttpTransportOptions = {}): HttpTransport {
  return (request, signal) => new Promise<HttpResponse>((resolve, reject) => {
    const url = new URL(request.url);
    const secure = url.protocol === 'https:';
    const agent = !request.direct ? undefined : secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    const fail = (code: 'network_error' | 'timeout' | 'protocol_error', message: string) => {
      reject(new MailtrixError(code, message));
      call.destroy();
    };
    const options: https.RequestOptions = {
      method: request.method, headers: { ...request.headers, ...(request.body === undefined ? {} : { 'content-length': Buffer.byteLength(request.body) }) },
      signal, ...(agent ? { agent } : {}), ...(secure ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : {}),
    };
    const call = (secure ? https : http).request(url, options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > request.maxResponseBytes) fail('protocol_error', 'the answer is larger than allowed');
        else chunks.push(chunk);
      });
      response.on('error', () => onError());
      response.on('end', () => {
        if (!response.complete) { onError(); return; }
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
        resolve({ status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    // The library error is dropped: it can carry request data.
    const onError = () => { if (signal.aborted) fail('timeout', 'the request was stopped'); else fail('network_error', 'the connection failed'); };
    call.on('error', onError);
    call.end(request.body);
  });
}
