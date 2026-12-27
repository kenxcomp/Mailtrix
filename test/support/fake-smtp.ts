/** Scripted SMTP server over real sockets. It logs every command and lets a test inject faults at each step. */
import net from 'node:net';
import tls from 'node:tls';

export interface SmtpCommand {
  /** Upper case: `EHLO`, `AUTH`, `MAIL`, `RCPT`, `DATA`, … and `MESSAGE` for the text after `DATA`. */
  name: string;
  /** The line as received. May contain credentials. Empty for `MESSAGE`. */
  line: string;
  connection: number;
  tls: boolean;
}
/** A message that the server took over. `data` has the dots of the transfer removed and keeps every other byte. */
export interface SmtpDelivery { from: string; recipients: string[]; data: Buffer; connection: number }

export type SmtpFault =
  /** Closes the connection without an answer. For `MESSAGE`: before the server takes the message. */
  | { kind: 'drop' }
  | { kind: 'hang' }
  | { kind: 'wait'; until: Promise<unknown> }
  /** These bytes instead of the answer, for example `550 no\r\n`. Nothing is taken over. `close` ends the connection after them. */
  | { kind: 'raw'; bytes: string; close?: boolean }
  /** Only for `MESSAGE`: the server takes the message over, then sends these bytes (none if missing) and closes or stays silent. */
  | { kind: 'accepted'; bytes?: string; then: 'close' | 'hang' }
  /** Only for `DATA`: allows the text and closes the connection when this many bytes of it have come. */
  | { kind: 'cut-text'; after: number };

export interface FakeSmtpOptions {
  security: 'tls' | 'starttls'; key: string | Buffer; cert: string | Buffer; user?: string; password?: string;
  /** With `starttls`: do not offer it. */
  hideStarttls?: boolean;
}

/** Ends the text. The line break before it belongs to the text. */
const END_OF_TEXT = Buffer.from('\r\n.\r\n');
const LINE_BREAK = Buffer.from('\r\n');

export class FakeSmtpServer {
  readonly commands: SmtpCommand[] = [];
  readonly deliveries: SmtpDelivery[] = [];
  /** Return a fault to change the answer to one command, or undefined for normal behavior. */
  fault: (command: SmtpCommand) => SmtpFault | undefined = () => undefined;
  /** Runs when a message was taken over, before its answer: for example to put it into a fake mailbox. */
  onDelivery: (delivery: SmtpDelivery) => void | Promise<void> = () => {};
  /** Announced as `SIZE` after `EHLO` and enforced with `552`, at `MAIL FROM` and after the text. Null: not announced and not enforced. */
  sizeLimit: number | null = null;
  /** Runs with the number of bytes of the text that have come. The server reads nothing more until it resolves, as a slow one does. */
  onText: ((bytes: number) => void | Promise<void>) | null = null;
  /** Recipients that get `550`. */
  readonly refused = new Set<string>();
  user: string;
  password: string;
  port = 0;
  connections = 0;
  readonly host = '127.0.0.1';
  readonly #options: FakeSmtpOptions;
  readonly #server: net.Server;
  readonly #sockets = new Set<net.Socket>();

  private constructor(options: FakeSmtpOptions) {
    this.#options = options;
    this.user = options.user ?? 'user@example.test';
    this.password = options.password ?? 'correct horse';
    const serve = (socket: net.Socket) => { this.connections += 1; new Conversation(this, options, socket, options.security === 'tls', this.connections); };
    this.#server = options.security === 'tls' ? tls.createServer({ key: options.key, cert: options.cert }, serve) : net.createServer(serve);
    this.#server.on('connection', (raw: net.Socket) => {
      this.#sockets.add(raw);
      raw.on('error', () => {});
      raw.on('close', () => this.#sockets.delete(raw));
    });
    this.#server.on('tlsClientError', () => {});
  }
  static async start(options: FakeSmtpOptions): Promise<FakeSmtpServer> {
    const server = new FakeSmtpServer(options);
    await new Promise<void>((resolve) => server.#server.listen(0, server.host, resolve));
    server.port = (server.#server.address() as net.AddressInfo).port;
    return server;
  }
  count(name: string): number { return this.commands.filter((c) => c.name === name).length; }
  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

class Conversation {
  #socket: net.Socket;
  #tls: boolean;
  #buffer = Buffer.alloc(0);
  #queue = Promise.resolve();
  #authenticated = false;
  /** What a running `AUTH LOGIN` still needs. */
  #login: string[] | null = null;
  #from: string | null = null;
  #recipients: string[] = [];
  /** The text so far, behind the line break that it begins after. Joined only at its end, because 20 MiB come in small pieces. */
  #text: { chunks: Buffer[]; bytes: number; tail: Buffer } | null = null;
  #cutAfter: number | null = null;
  readonly #server: FakeSmtpServer;
  readonly #options: FakeSmtpOptions;
  readonly #connection: number;

  constructor(server: FakeSmtpServer, options: FakeSmtpOptions, socket: net.Socket, secure: boolean, connection: number) {
    this.#server = server;
    this.#options = options;
    this.#socket = socket;
    this.#tls = secure;
    this.#connection = connection;
    this.#attach(socket);
    this.#send('220 mail.example.test ESMTP\r\n');
  }

  #attach(socket: net.Socket): void { socket.on('data', this.#onData); socket.on('error', () => {}); }
  #send(bytes: string): void { if (!this.#socket.destroyed) this.#socket.write(bytes); }
  readonly #onData = (chunk: Buffer): void => {
    const socket = this.#socket;
    const slow = this.#text !== null && this.#server.onText !== null;
    if (slow) socket.pause();
    this.#queue = this.#queue.then(async () => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      await this.#read();
      if (this.#text) await this.#server.onText?.(this.#text.bytes - LINE_BREAK.length);
      if (slow) socket.resume();
    }).catch(() => { this.#socket.destroy(); });
  };

  async #read(): Promise<void> {
    for (;;) {
      const text = this.#text;
      if (text) {
        const window = Buffer.concat([text.tail, this.#buffer]);
        const end = window.indexOf(END_OF_TEXT);
        const start = text.bytes - text.tail.length;
        text.chunks.push(this.#buffer);
        text.bytes += this.#buffer.length;
        text.tail = Buffer.from(window.subarray(1 - END_OF_TEXT.length));
        this.#buffer = Buffer.alloc(0);
        if (this.#cutAfter !== null && text.bytes - LINE_BREAK.length >= this.#cutAfter) { this.#socket.destroy(); return; }
        if (end < 0) return;
        const all = Buffer.concat(text.chunks);
        const data = all.subarray(LINE_BREAK.length, start + end + LINE_BREAK.length);
        this.#buffer = all.subarray(start + end + END_OF_TEXT.length);
        this.#text = null;
        await this.#message(Buffer.from(data.toString('latin1').replace(/^\./gm, ''), 'latin1'));
        continue;
      }
      const end = this.#buffer.indexOf('\r\n');
      if (end < 0) return;
      const line = this.#buffer.subarray(0, end).toString('utf8');
      this.#buffer = this.#buffer.subarray(end + 2);
      await this.#command(line);
    }
  }

  /** True when the normal answer must not follow. */
  async #faulted(command: SmtpCommand): Promise<SmtpFault | null> {
    this.#server.commands.push(command);
    const fault = this.#server.fault(command);
    if (fault?.kind === 'wait') { await fault.until; return null; }
    if (fault?.kind === 'hang') return new Promise(() => {});
    if (fault?.kind === 'drop') { this.#socket.destroy(); return fault; }
    if (fault?.kind === 'raw') { this.#send(fault.bytes); if (fault.close) this.#socket.end(); return fault; }
    return fault ?? null;
  }

  async #message(data: Buffer): Promise<void> {
    const fault = await this.#faulted({ name: 'MESSAGE', line: '', connection: this.#connection, tls: this.#tls });
    const [from, recipients] = [this.#from ?? '', this.#recipients];
    [this.#from, this.#recipients] = [null, []];
    if (fault && fault.kind !== 'accepted') return;
    if (this.#server.sizeLimit !== null && data.length > this.#server.sizeLimit) { this.#send('552 5.3.4 message too big\r\n'); return; }
    const delivery = { from, recipients, data, connection: this.#connection };
    this.#server.deliveries.push(delivery);
    await this.#server.onDelivery(delivery);
    if (!fault) { this.#send('250 2.0.0 queued\r\n'); return; }
    if (fault.bytes) this.#send(fault.bytes);
    if (fault.then === 'close') this.#socket.end();
  }

  async #command(line: string): Promise<void> {
    const name = this.#login ? 'AUTH' : (/^\w+/.exec(line)?.[0] ?? '').toUpperCase();
    const fault = await this.#faulted({ name, line, connection: this.#connection, tls: this.#tls });
    if (fault && fault.kind !== 'cut-text') return;
    if (this.#login) { this.#continueLogin(line); return; }
    const offersTls = this.#options.security === 'starttls' && !this.#options.hideStarttls && !this.#tls;
    switch (name) {
      case 'EHLO': this.#send(`250-mail.example.test\r\n${offersTls ? '250-STARTTLS\r\n' : this.#tls ? '250-AUTH PLAIN LOGIN\r\n' : ''}${this.#server.sizeLimit === null ? '' : `250-SIZE ${this.#server.sizeLimit}\r\n`}250 8BITMIME\r\n`); return;
      case 'NOOP': case 'RSET': if (name === 'RSET') [this.#from, this.#recipients] = [null, []]; this.#send('250 ok\r\n'); return;
      case 'QUIT': this.#send('221 bye\r\n'); this.#socket.end(); return;
      case 'STARTTLS': {
        if (!offersTls) { this.#send('502 not available\r\n'); return; }
        this.#send('220 go\r\n');
        this.#socket.removeListener('data', this.#onData);
        this.#socket = new tls.TLSSocket(this.#socket, { isServer: true, key: this.#options.key, cert: this.#options.cert });
        this.#tls = true;
        this.#attach(this.#socket);
        return;
      }
      case 'AUTH': this.#auth(line); return;
    }
    if (!this.#authenticated) { this.#send('530 5.7.0 authentication required\r\n'); return; }
    const address = /^(?:MAIL FROM|RCPT TO):<([^<>]*)>/i.exec(line)?.[1];
    if (name === 'MAIL' && address !== undefined) {
      const size = Number(/\sSIZE=(\d+)/i.exec(line)?.[1] ?? 0);
      if (this.#server.sizeLimit !== null && size > this.#server.sizeLimit) { this.#send('552 5.3.4 message too big\r\n'); return; }
      [this.#from, this.#recipients] = [address, []];
      this.#send('250 ok\r\n');
      return;
    }
    if (name === 'RCPT' && address !== undefined && this.#from !== null) {
      if (this.#server.refused.has(address)) { this.#send('550 5.1.1 no such user\r\n'); return; }
      this.#recipients.push(address);
      this.#send('250 ok\r\n');
      return;
    }
    if (name === 'DATA') {
      if (this.#recipients.length === 0) { this.#send('554 no valid recipients\r\n'); return; }
      this.#cutAfter = fault?.kind === 'cut-text' ? fault.after : null;
      this.#text = { chunks: [LINE_BREAK], bytes: LINE_BREAK.length, tail: LINE_BREAK };
      this.#send('354 go\r\n');
      return;
    }
    this.#send('500 what?\r\n');
  }

  #auth(line: string): void {
    if (!this.#tls) { this.#send('538 5.7.11 encryption required\r\n'); return; }
    const [, mechanism = '', initial] = line.split(' ');
    const text = (value: string) => Buffer.from(value, 'base64').toString('utf8');
    if (mechanism.toUpperCase() === 'PLAIN' && initial) { const [, user, password] = text(initial).split('\0'); this.#finishLogin(user, password); return; }
    if (mechanism.toUpperCase() !== 'LOGIN') { this.#send('504 not supported\r\n'); return; }
    this.#login = initial ? [text(initial)] : [];
    this.#send(`334 ${Buffer.from(initial ? 'Password:' : 'Username:').toString('base64')}\r\n`);
  }
  #continueLogin(line: string): void {
    this.#login!.push(Buffer.from(line, 'base64').toString('utf8'));
    if (this.#login!.length < 2) { this.#send(`334 ${Buffer.from('Password:').toString('base64')}\r\n`); return; }
    const [user, password] = this.#login!;
    this.#login = null;
    this.#finishLogin(user, password);
  }
  #finishLogin(user: string | undefined, password: string | undefined): void {
    this.#authenticated = user === this.#server.user && password === this.#server.password;
    this.#send(this.#authenticated ? '235 2.7.0 accepted\r\n' : '535 5.7.8 rejected\r\n');
  }
}
