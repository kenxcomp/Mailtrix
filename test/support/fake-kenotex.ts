/**
 * The local HTTP API of Kenotex, with the answers of the real app at API version 7. Run as a program it is a server in a
 * process of its own: see `KenotexProcess`.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KENOTEX_FILES } from '../../src/domain/contracts/settings.ts';

export interface KenotexInstance { apiVersion: number; identity: string; pid: number; port: number }
export interface KenotexRequest { method: string; path: string; query: Record<string, string>; authorization: string | null; body: any }
export interface KenotexItem { kind: 'todo' | 'event'; id: string; fields: Record<string, any>; /** Not in lists yet, as if the creation were still under way. */ hidden: boolean }
export interface KenotexAnswer { status: number; json?: unknown; headers?: Record<string, string>; body?: string }
export type KenotexReply = KenotexAnswer | 'drop' | 'hang';

export class FakeKenotex {
  readonly dir: string;
  readonly token = randomBytes(32).toString('base64url');
  readonly requests: KenotexRequest[] = [];
  readonly items: KenotexItem[] = [];
  categories = [{ id: 'cat-default-work', name: 'Work' }, { id: '01a25495-0000-7000-8000-000000000001', name: 'Mail' }];
  identity: string;
  apiVersion: number;
  /** Before the effect. `undefined` keeps the normal answer. */
  intercept: (request: KenotexRequest) => KenotexReply | undefined | Promise<KenotexReply | undefined> = () => undefined;
  /** After the effect. */
  after: (request: KenotexRequest, answer: KenotexAnswer) => KenotexReply | undefined | Promise<KenotexReply | undefined> = () => undefined;
  readonly #server: http.Server;

  private constructor(dir: string, options: { identity?: string; apiVersion?: number }) {
    this.dir = dir;
    this.identity = options.identity ?? 'production';
    this.apiVersion = options.apiVersion ?? 7;
    this.#server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => { void this.#answer(req, res, Buffer.concat(chunks).toString('utf8')); });
      req.on('error', () => {});
      res.on('error', () => {});
    });
  }
  /** Starts the server and writes both files. */
  static async start(dir: string, options: { identity?: string; apiVersion?: number } = {}): Promise<FakeKenotex> {
    const fake = new FakeKenotex(dir, options);
    fake.#server.listen(0, '127.0.0.1');
    await once(fake.#server, 'listening');
    writeKenotexFiles(dir, fake.instance, fake.token);
    return fake;
  }
  get port(): number { return (this.#server.address() as AddressInfo).port; }
  get instance(): KenotexInstance { return { apiVersion: this.apiVersion, identity: this.identity, pid: process.pid, port: this.port }; }
  /** Every request that carried any `Authorization` header. */
  get authorized(): KenotexRequest[] { return this.requests.filter((r) => r.authorization !== null); }
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #answer(req: http.IncomingMessage, res: http.ServerResponse, text: string): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let body: unknown = null;
    try { if (text !== '') body = JSON.parse(text); } catch { body = text; }
    const request = { method: req.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: req.headers.authorization ?? null, body };
    this.requests.push(request);
    let reply = await this.intercept(request);
    if (reply === undefined) {
      const answer = this.#handle(request);
      reply = (await this.after(request, answer)) ?? answer;
    }
    if (reply === 'hang') return;
    if (reply === 'drop') { req.socket.destroy(); return; }
    res.writeHead(reply.status, { 'content-type': 'application/json', connection: 'close', 'x-kenotex-api-version': String(this.apiVersion), ...reply.headers });
    res.end(reply.body ?? JSON.stringify(reply.json));
  }

  #handle({ method, path, query, authorization, body }: KenotexRequest): KenotexAnswer {
    if (method === 'GET' && path === '/health') return { status: 200, json: { status: 'ok', apiVersion: this.apiVersion, minClientApiVersion: 1, identity: this.identity, capabilities: ['agent-thread-lookup'] } };
    if (authorization !== `Bearer ${this.token}`) return kenotexFailure(401, 'UNAUTHORIZED', 'Invalid or missing bearer token');
    const listed = (kind: KenotexItem['kind']) => this.items.filter((item) => item.kind === kind && !item.hidden).map(({ id, fields }) => ({ id, ...fields }));
    const created = (kind: KenotexItem['kind'], fields: Record<string, any>) => {
      const item: KenotexItem = { kind, id: randomUUID(), fields, hidden: false };
      this.items.push(item);
      return { status: 201, json: { ok: true, data: { id: item.id, ...fields } } };
    };
    const date = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/;
    const day = /^\d{4}-\d{2}-\d{2}$/;
    switch (`${method} ${path}`) {
      case 'GET /v1/categories': return { status: 200, json: { ok: true, data: this.categories } };
      case 'GET /v1/todos': return { status: 200, json: { ok: true, data: listed('todo').slice(0, Number(query['limit'] ?? 50)) } };
      case 'GET /v1/events': {
        const { from = '', to = '' } = query;
        if (!day.test(from) || !day.test(to)) return kenotexFailure(422, 'VALIDATION_ERROR');
        return { status: 200, json: { ok: true, data: listed('event').filter((e: any) => e.startDate.slice(0, 10) <= to && e.endDate.slice(0, 10) >= from) } };
      }
      case 'POST /v1/todos':
        if (typeof body?.title !== 'string' || body.title === '' || !this.categories.some((c) => c.id === body.categoryId) || (body.deadline !== undefined && !date.test(body.deadline))) return kenotexFailure(422, 'VALIDATION_ERROR');
        return created('todo', body);
      case 'POST /v1/events':
        if (typeof body?.title !== 'string' || body.title === '' || !date.test(body.startDate) || !date.test(body.endDate) || body.endDate < body.startDate) return kenotexFailure(422, 'VALIDATION_ERROR');
        return created('event', body);
    }
    return kenotexFailure(404, 'NOT_FOUND');
  }
}

export function kenotexFailure(status: number, code: string, message = 'fixture error'): KenotexAnswer { return { status, json: { error: { code, message }, ok: false } }; }

/** Writes the two files as the app does: only the owner can read them. */
export function writeKenotexFiles(dir: string, instance: KenotexInstance, token: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of [[KENOTEX_FILES.instance, JSON.stringify(instance)], [KENOTEX_FILES.token, token]] as const) {
    writeFileSync(join(dir, name), text, { mode: 0o600 });
    chmodSync(join(dir, name), 0o600);
  }
}

/**
 * The same server in another process, which only gives the normal answers. For tests of who owns the port: a check that
 * mistakes the product's own end of the connection for the server's cannot pass against it.
 */
export class KenotexProcess {
  readonly instance: KenotexInstance;
  readonly token: string;
  readonly requests: KenotexRequest[] = [];
  readonly #child: ChildProcess;
  private constructor(child: ChildProcess, instance: KenotexInstance, token: string) {
    this.#child = child;
    this.instance = instance;
    this.token = token;
    child.on('message', (request: KenotexRequest) => { this.requests.push(request); });
  }
  static async start(t: TestContext, dir: string, options: { identity?: string; apiVersion?: number } = {}): Promise<KenotexProcess> {
    const child = fork(fileURLToPath(import.meta.url), [dir, JSON.stringify(options)], { env: { PATH: process.env['PATH'] ?? '' }, execArgv: [] });
    t.after(() => { child.kill('SIGKILL'); });
    const [ready] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('the fake Kenotex did not start'); })]);
    return new KenotexProcess(child, ready.instance, ready.token);
  }
  /** Ends the process. Its files stay, with a pid that is no longer alive. */
  async kill(): Promise<void> {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    const exit = once(this.#child, 'exit');
    this.#child.kill('SIGKILL');
    await exit;
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const fake = await FakeKenotex.start(process.argv[2]!, JSON.parse(process.argv[3]!));
  fake.after = (request) => { process.send!(request); return undefined; };
  process.on('disconnect', () => process.exit(0));
  process.send({ instance: fake.instance, token: fake.token });
}
