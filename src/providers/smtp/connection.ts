import net from 'node:net';
import tls from 'node:tls';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { EngineTimings, SmtpConfig } from '../../domain/types.ts';
import { toSafeError } from '../imap/errors.ts';
import { tlsOptions } from '../imap/tls-policy.ts';

/** One complete answer. The text is untrusted and never leaves the SMTP modules. */
export interface Reply { code: number; lines: string[] }

const REPLY_MAX_BYTES = 64 * 1024;
const QUIT_MS = 2_000;

/** One connection, one command at a time. Only an answer whose last line has come completely counts as an answer. */
export class SmtpConnection {
  readonly #signal: AbortSignal;
  readonly #idleMs: number;
  #socket: net.Socket;
  #buffer = '';
  #failure: MailtrixError | null = null;
  #wake: () => void = () => {};

  private constructor(socket: net.Socket, signal: AbortSignal, idleMs: number) {
    this.#socket = socket;
    this.#signal = signal;
    this.#idleMs = idleMs;
    signal.addEventListener('abort', this.#stop, { once: true });
    this.#attach();
  }

  /** Connected. The greeting of the server is still to be read. */
  static async open({ host, port, tlsMode, trustedCertPem }: SmtpConfig, timings: EngineTimings, signal: AbortSignal): Promise<SmtpConnection> {
    if (signal.aborted) throw stopped();
    const socket = tlsMode === 'tls' ? tls.connect({ ...secureOptions({ host, trustedCertPem }), host, port }) : net.connect({ host, port });
    const connection = new SmtpConnection(socket, signal, timings.socketIdleTimeoutMs ?? LIMITS.socketIdleTimeoutMs);
    try {
      await connection.#ready(tlsMode === 'tls' ? 'secureConnect' : 'connect', timings.connectTimeoutMs ?? LIMITS.connectTimeoutMs);
      return connection;
    } catch (error) { connection.destroy(); throw error; }
  }

  /** Continues with TLS on the same connection. */
  async secure(smtp: SmtpConfig, timings: EngineTimings): Promise<void> {
    this.assertQuiet();
    this.#socket.removeAllListeners('data');
    this.#socket = tls.connect({ ...secureOptions(smtp), socket: this.#socket });
    this.#attach();
    await this.#ready('secureConnect', timings.connectTimeoutMs ?? LIMITS.connectTimeoutMs);
  }

  async command(line: string): Promise<Reply> { return this.write(`${line}\r\n`, this.#idleMs); }

  /** Sends bytes and waits for the answer to them. The time for the answer starts when the bytes have left, for which there are `leaveMs`. */
  async write(bytes: string | Buffer, waitMs: number, leaveMs = waitMs): Promise<Reply> {
    this.assertQuiet();
    let left = false;
    this.#socket.write(bytes, () => { left = true; this.#wake(); });
    // A server can refuse a long text before it has all of it.
    await this.#until(leaveMs, () => (left || this.#buffer.includes('\n') ? true : null));
    return this.read(waitMs);
  }

  read(waitMs: number): Promise<Reply> {
    return this.#until(waitMs, () => {
      const reply = this.#take();
      if (!reply && this.#buffer.length > REPLY_MAX_BYTES) throw unexpected();
      return reply;
    });
  }

  /** Says goodbye without waiting for it. The result is known, so nothing here can fail. */
  quit(): void {
    if (this.#failure || this.#socket.destroyed) { this.destroy(); return; }
    this.#signal.removeEventListener('abort', this.#stop);
    this.#socket.end('QUIT\r\n');
    this.#socket.resume();
    setTimeout(() => this.destroy(), QUIT_MS).unref();
  }

  destroy(): void {
    this.#signal.removeEventListener('abort', this.#stop);
    this.#socket.destroy();
  }

  readonly #stop = (): void => { this.#fail(stopped()); this.destroy(); };

  #attach(): void {
    const socket = this.#socket;
    socket.on('data', (chunk: Buffer) => { this.#buffer += chunk.toString('latin1'); this.#wake(); });
    // Stays attached for good: an `error` event without a listener would end the process.
    socket.on('error', (error) => this.#fail(toSafeError(error)));
    socket.on('close', () => this.#fail(new MailtrixError('network_error', 'the connection was lost')));
  }

  #fail(error: MailtrixError): void { this.#failure ??= error; this.#wake(); }

  async #ready(event: 'connect' | 'secureConnect', waitMs: number): Promise<void> {
    let ready = false;
    this.#socket.once(event, () => { ready = true; this.#wake(); });
    await this.#until(waitMs, () => (ready ? true : null));
  }

  /** What `take` finds. Looks again whenever something has happened on the connection. */
  async #until<T>(waitMs: number, take: () => T | null): Promise<T> {
    let late = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      for (;;) {
        const found = take();
        if (found !== null) return found;
        if (this.#failure) throw this.#failure;
        if (late) throw new MailtrixError('timeout', 'the mail server did not answer in time');
        timer ??= setTimeout(() => { late = true; this.#wake(); }, waitMs);
        await new Promise<void>((resolve) => { this.#wake = resolve; });
      }
    } finally { clearTimeout(timer); }
  }

  /** What has come without a question would be taken for the answer to the next one. */
  assertQuiet(): void {
    if (this.#failure) throw this.#failure;
    if (this.#buffer !== '') throw unexpected();
  }

  #take(): Reply | null {
    const lines: string[] = [];
    for (let from = 0; ;) {
      const end = this.#buffer.indexOf('\n', from);
      if (end < 0) return null;
      const line = /^(\d{3})(?:([ -])(.*))?$/.exec(this.#buffer.slice(from, end).replace(/\r$/, ''));
      if (!line) throw unexpected();
      lines.push(line[3] ?? '');
      from = end + 1;
      if (line[2] === '-') continue;
      this.#buffer = this.#buffer.slice(from);
      return { code: Number(line[1]), lines };
    }
  }
}

const secureOptions = (smtp: Pick<SmtpConfig, 'host' | 'trustedCertPem'>) => ({ ...tlsOptions(smtp), ...(net.isIP(smtp.host) ? {} : { servername: smtp.host }) });
const stopped = () => new MailtrixError('network_error', 'the connection was stopped');
export const unexpected = () => new MailtrixError('protocol_error', 'the mail server gave an unexpected answer');
