import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OAuthProviderKind } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import { Secret } from '../domain/secret.ts';

const PORT_ATTEMPTS = 5;
const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' };

export interface CodeReceiver {
  redirectUri: string;
  /** Settles with the first valid request: the code, or `oauth_failed` when the login was declined. */
  answer: Promise<Secret>;
  /** Frees the port. Connections that wait for their answer still get it. */
  close(): void;
}

/** Waits on the loopback interface for the browser to come back. Anything but the expected request gets a 400 and changes nothing. */
export async function receiveCode(provider: OAuthProviderKind, state: string): Promise<CodeReceiver> {
  const name = provider === 'gmail' ? '127.0.0.1' : 'localhost';
  let settle: { resolve: (code: Secret) => void; reject: (error: MailtrixError) => void } | null = null;
  const answer = new Promise<Secret>((resolve, reject) => { settle = { resolve, reject }; });
  // It may be declined before anyone waits for it.
  answer.catch(() => {});

  const handler = (port: number): http.RequestListener => (request, response) => {
    const result = settle && request.method === 'GET' && request.headers.host === `${name}:${port}` ? readRedirect(request.url ?? '', state) : null;
    if (!result || !settle) { response.writeHead(400, TEXT).end('This is not the expected login answer.\n'); return; }
    const waiting = settle;
    settle = null;
    response.writeHead(200, TEXT).end(result.code ? 'Mailtrix received the login. You can close this page.\n' : 'The login was not completed. You can close this page.\n');
    if (result.code) waiting.resolve(result.code);
    else waiting.reject(new MailtrixError('oauth_failed', 'the login was declined'));
  };

  const { port, servers } = await listen(handler, name === 'localhost');
  return {
    redirectUri: `http://${name}:${port}/`, answer,
    close: () => { for (const server of servers) { server.close(); server.closeIdleConnections(); } },
  };
}

/** Exactly one right `state` and exactly one `code` or `error`. */
function readRedirect(target: string, state: string): { code: Secret | null } | null {
  if (!/^\/(\?|$)/.test(target)) return null;
  const query = new URLSearchParams(target.slice(2));
  const [states, codes, errors] = [query.getAll('state'), query.getAll('code'), query.getAll('error')];
  if (states.length !== 1 || !sameText(states[0]!, state) || codes.length + errors.length !== 1) return null;
  if (codes[0] === '' || errors[0] === '') return null;
  return { code: codes[0] === undefined ? null : new Secret(codes[0]) };
}

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * A random port on 127.0.0.1. For `localhost` the browser may prefer IPv6, so the same port is taken there as well. If
 * another program has it, that program would get the code: then both start again with another port.
 */
async function listen(handler: (port: number) => http.RequestListener, both: boolean): Promise<{ port: number; servers: http.Server[] }> {
  for (let attempt = 1; ; attempt += 1) {
    const server = await open('127.0.0.1', 0);
    const { port } = server.address() as AddressInfo;
    server.on('request', handler(port));
    if (!both) return { port, servers: [server] };
    try {
      const second = await open('::1', port);
      second.on('request', handler(port));
      return { port, servers: [server, second] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') return { port, servers: [server] };
      server.close();
      if (attempt >= PORT_ATTEMPTS) throw new MailtrixError('oauth_failed', 'no free port for the login on this computer');
    }
  }
}

async function open(host: string, port: number): Promise<http.Server> {
  const server = http.createServer();
  server.listen(port, host);
  await once(server, 'listening');
  return server;
}
