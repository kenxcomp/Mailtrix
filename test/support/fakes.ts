import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { Clock, CredentialStore, LocalZone, MessageDispatch, NotifierChannel } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { NotificationPayload } from '../../src/domain/types.ts';

/** Time moves only through `advance`, which also lets real I/O and promise callbacks run in between. */
export class FakeClock implements Clock {
  #now: number;
  #sleepers: { at: number; wake: () => void }[] = [];
  constructor(start: Date | number = Date.UTC(2026, 5, 15, 12, 0, 0)) { this.#now = Number(start); }
  now(): Date { return new Date(this.#now); }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const sleeper = { at: this.#now + ms, wake: () => { signal?.removeEventListener('abort', onAbort); resolve(); } };
      const onAbort = () => { this.#sleepers = this.#sleepers.filter((s) => s !== sleeper); reject(signal!.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#sleepers.push(sleeper);
    });
  }
  /** Moves time forward, waking sleepers in order. */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms;
    for (;;) {
      const next = this.#sleepers.filter((s) => s.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.#sleepers = this.#sleepers.filter((s) => s !== next);
      this.#now = Math.max(this.#now, next.at);
      next.wake();
      await new Promise((r) => setImmediate(r));
    }
    this.#now = end;
    await new Promise((r) => setImmediate(r));
  }
  /** Jumps without waking sleepers one by one, like a computer that slept. All due sleepers wake at the end. */
  async jump(ms: number): Promise<void> {
    this.#now += ms;
    const due = this.#sleepers.filter((s) => s.at <= this.#now);
    this.#sleepers = this.#sleepers.filter((s) => s.at > this.#now);
    for (const s of due) s.wake();
    await new Promise((r) => setImmediate(r));
  }
}

/** The zone of the computer, which a test can change while the product runs. Pass `zone.read` as `zone`. */
export class FakeZone {
  name: string;
  constructor(name = 'UTC') { this.name = name; }
  readonly read: LocalZone = () => this.name;
}

/** The last step before a whole message can be sent, with its two companions, for a test of a writer alone. */
export function messageDispatch(dispatch: () => void | Promise<void>, { prepare = () => {}, release = () => {} }: { prepare?: () => void | Promise<void>; release?: () => void | Promise<void> } = {}): MessageDispatch {
  return Object.assign(async () => { await dispatch(); }, { prepare: async () => { await prepare(); }, release: async () => { await release(); } });
}

/** In-memory credential store. Set `unavailable` to simulate a locked keychain, `failAfterParts` for a write of a bundle that ends in the middle. */
export class MemoryCredentialStore implements CredentialStore {
  readonly items = new Map<string, string>();
  unavailable = false;
  failAfterParts: number | null = null;
  /** Every reference that was read, in order. */
  readonly reads: string[] = [];
  #check(): void { if (this.unavailable) throw new MailtrixError('credential_unavailable'); }
  async set(ref: string, secret: Secret): Promise<void> { this.#check(); this.items.set(ref, secret.reveal()); }
  async setParts(parts: readonly { ref: string; secret: Secret }[]): Promise<void> {
    this.#check();
    const failAfter = this.failAfterParts;
    for (const [index, { ref, secret }] of parts.entries()) {
      if (index === failAfter) throw new MailtrixError('credential_unavailable');
      this.items.set(ref, secret.reveal());
    }
    if (failAfter !== null && failAfter >= parts.length) throw new MailtrixError('credential_unavailable');
  }
  async get(ref: string): Promise<Secret> {
    this.reads.push(ref);
    this.#check();
    const value = this.items.get(ref);
    if (value === undefined) throw new MailtrixError('credential_missing');
    return new Secret(value);
  }
  async delete(ref: string): Promise<void> { this.#check(); this.items.delete(ref); }
}

/** Records notifications. `outcome` may throw or return `unknown` to simulate failures. */
export class RecordingNotifier implements NotifierChannel {
  readonly id = 'recording';
  readonly delivered: NotificationPayload[] = [];
  outcome: (n: NotificationPayload) => 'sent' | 'unknown' | Promise<'sent' | 'unknown'> = () => 'sent';
  async deliver(notification: NotificationPayload): Promise<'sent' | 'unknown'> {
    this.delivered.push(notification);
    return this.outcome(notification);
  }
}

export interface RecordedHttpRequest { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
export type MockHttpReply = { status?: number; headers?: Record<string, string>; body?: string } | 'hang' | 'drop';

/** Loopback HTTP server for model endpoints. Records requests; `reply` decides the answer. */
export class MockHttpServer {
  readonly requests: RecordedHttpRequest[] = [];
  reply: (request: RecordedHttpRequest) => MockHttpReply | Promise<MockHttpReply> = () => ({ status: 500 });
  readonly #server: http.Server;
  private constructor() {
    this.#server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const recorded = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() };
        this.requests.push(recorded);
        const reply = await this.reply(recorded);
        if (reply === 'hang') return;
        if (reply === 'drop') { req.socket.destroy(); return; }
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
        res.end(reply.body ?? '');
      });
    });
  }
  static async start(): Promise<MockHttpServer> {
    const mock = new MockHttpServer();
    mock.#server.listen(0, '127.0.0.1');
    await once(mock.#server, 'listening');
    return mock;
  }
  get url(): string { return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`; }
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
