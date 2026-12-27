import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { createHttpTransport } from '../../src/app/http.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { Clock, HttpRequest, HttpTransport } from '../../src/domain/ports.ts';

export interface VendorRequest {
  method: string;
  /** With the vendor's real origin, as the product asked for it. */
  url: URL;
  headers: http.IncomingHttpHeaders;
  /** `bytes` as UTF-8. */
  body: string;
  bytes: Buffer;
  /** The test clock when the request arrived. */
  at: number;
}
export interface VendorAnswer { status?: number; headers?: Record<string, string>; json?: unknown; body?: string | Uint8Array }
/** `hang` never answers. `drop` closes the connection after reading the request. `cut` closes it in the middle of the answer. */
export type VendorReply = VendorAnswer | 'hang' | 'drop' | 'cut';
type Handler = (request: VendorRequest) => VendorReply | Promise<VendorReply>;

/** One vendor host as a loopback HTTP server. The `Date` header comes from the test clock. */
export class VendorHost {
  readonly origin: string;
  readonly requests: VendorRequest[] = [];
  /** Fault injection. Runs before the normal answer, which `undefined` keeps. */
  intercept: (request: VendorRequest) => VendorReply | undefined | Promise<VendorReply | undefined> = () => undefined;
  /** Fault injection after the effect: replaces the answer that the vendor would give, which `undefined` keeps. Not asked when `intercept` answered. */
  after: (request: VendorRequest, answer: VendorReply) => VendorReply | undefined | Promise<VendorReply | undefined> = () => undefined;
  readonly #server: http.Server;
  readonly #clock: Clock;
  readonly #handler: Handler;

  constructor(origin: string, clock: Clock, handler: Handler) {
    this.origin = origin;
    this.#clock = clock;
    this.#handler = handler;
    this.#server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => { void this.#answer(req, res, Buffer.concat(chunks)); });
      req.on('error', () => {});
      res.on('error', () => {});
    });
  }
  async start(): Promise<void> { this.#server.listen(0, '127.0.0.1'); await once(this.#server, 'listening'); }
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
  get address(): string { return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`; }
  count(match: (request: VendorRequest) => boolean): number { return this.requests.filter(match).length; }

  async #answer(req: http.IncomingMessage, res: http.ServerResponse, bytes: Buffer): Promise<void> {
    const request: VendorRequest = { method: req.method ?? '', url: new URL(this.origin + (req.url ?? '/')), headers: req.headers, body: bytes.toString('utf8'), bytes, at: this.#clock.now().getTime() };
    this.requests.push(request);
    let reply: VendorReply;
    try {
      const injected = await this.intercept(request);
      if (injected !== undefined) reply = injected;
      else {
        reply = await this.#handler(request);
        reply = (await this.after(request, reply)) ?? reply;
      }
    } catch (error) {
      // A bug in a test or fake must be visible, not look like a flaky vendor.
      process.stderr.write(`fake vendor failed: ${error instanceof Error ? error.stack : String(error)}\n`);
      reply = { status: 599, json: { fake_server_error: true } };
    }
    if (reply === 'hang') return;
    if (reply === 'drop') { req.socket.destroy(); return; }
    const cut = reply === 'cut';
    const answer: VendorAnswer = reply === 'cut' ? { body: 'x'.repeat(100) } : reply;
    const content = answer.json !== undefined ? Buffer.from(JSON.stringify(answer.json)) : Buffer.from(answer.body ?? '');
    const headers: Record<string, string> = { 'content-type': 'application/json', date: this.#clock.now().toUTCString(), 'content-length': String(content.length), ...answer.headers };
    for (const name of Object.keys(headers)) if (headers[name] === '') delete headers[name];
    res.sendDate = false;
    res.writeHead(answer.status ?? 200, headers);
    if (cut) { res.write(content.subarray(0, 10), () => req.socket.destroy()); return; }
    res.end(content);
  }
}

/**
 * Stands between the product and the internet. Requests to a vendor go to its fake, requests to a literal loopback address
 * go through unchanged, and anything else is refused and noted in `escaped`. The product keeps its real constants,
 * so the log shows exactly which hosts, paths and headers it would use.
 */
export class VendorNet {
  readonly hosts = new Map<string, VendorHost>();
  /** Every request in order, before routing. */
  readonly sent: HttpRequest[] = [];
  readonly escaped: string[] = [];
  /** Origins that cannot be reached at all. */
  readonly offline = new Set<string>();
  readonly #real = createHttpTransport();
  readonly #clock: Clock;
  constructor(t: TestContext, clock: Clock) {
    this.#clock = clock;
    t.after(async () => { for (const host of this.hosts.values()) await host.stop(); });
  }

  async host(origin: string, handler: Handler): Promise<VendorHost> {
    const host = new VendorHost(origin, this.#clock, handler);
    await host.start();
    this.hosts.set(origin, host);
    return host;
  }

  /** Pass as `http` to the services and the engine. */
  readonly transport: HttpTransport = async (request, signal) => {
    this.sent.push(request);
    const url = new URL(request.url);
    const host = this.hosts.get(url.origin);
    if (this.offline.has(url.origin)) throw new MailtrixError('network_error', 'the connection failed', { requestSent: false });
    if (!host) {
      if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') return this.#real(request, signal);
      this.escaped.push(`${request.method} ${url.origin}`);
      throw new MailtrixError('network_error', 'the connection failed', { requestSent: false });
    }
    // The fake is on loopback, so the address check cannot apply. `sent` keeps the flag for assertions.
    const { guard: _guard, ...rest } = request;
    return this.#real({ ...rest, url: host.address + url.pathname + url.search, direct: true }, signal);
  };
}
