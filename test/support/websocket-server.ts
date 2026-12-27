import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OPCODES = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;

/** One client of the server below. */
export class WebSocketPeer {
  readonly messages: { opcode: number; data: Buffer }[] = [];
  closed = false;
  onMessage: (data: Buffer) => void = () => {};
  readonly #socket: Socket;
  #buffer = Buffer.alloc(0);
  constructor(socket: Socket, head: Buffer) {
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => this.#read(chunk));
    socket.on('close', () => { this.closed = true; });
    socket.on('error', () => {});
    if (head.length > 0) this.#read(head);
  }
  /** One frame. `final: false` and then `continuation` make a message in pieces. */
  send(data: Uint8Array | string, opcode: number = OPCODES.binary, final = true): void {
    const payload = Buffer.from(data as Uint8Array);
    const head = payload.length < 126 ? Buffer.from([0, payload.length]) : payload.length < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
    head[0] = (final ? 0x80 : 0) | opcode;
    if (head.length === 4) { head[1] = 126; head.writeUInt16BE(payload.length, 2); }
    if (head.length === 10) { head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
    this.#socket.write(Buffer.concat([head, payload]));
  }
  close(code = 1000): void { const reason = Buffer.alloc(2); reason.writeUInt16BE(code); this.send(reason, OPCODES.close); }
  destroy(): void { this.#socket.destroy(); }

  #read(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const at = this.#buffer;
      if (at.length < 2) return;
      let length = at[1]! & 0x7f;
      let offset = 2;
      if (length === 126) { if (at.length < 4) return; length = at.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (at.length < 10) return; length = Number(at.readBigUInt64BE(2)); offset = 10; }
      if ((at[1]! & 0x80) === 0) throw new Error('a client has to mask its frames');
      if (at.length < offset + 4 + length) return;
      const mask = at.subarray(offset, offset + 4);
      const data = Buffer.from(at.subarray(offset + 4, offset + 4 + length)).map((byte, index) => byte ^ mask[index % 4]!) as Buffer;
      this.#buffer = at.subarray(offset + 4 + length);
      const opcode = at[0]! & 0x0f;
      this.messages.push({ opcode, data: Buffer.from(data) });
      if (opcode === OPCODES.close) { if (!this.closed) this.send(data, OPCODES.close); this.#socket.end(); }
      else if (opcode === OPCODES.binary) this.onMessage(Buffer.from(data));
    }
  }
}

/** A WebSocket server on loopback, for the built-in connector only. The fakes of the vendors have no socket. */
export class WebSocketServer {
  readonly peers: WebSocketPeer[] = [];
  readonly handshakes: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  /** A status refuses the handshake; `hang` never answers it. */
  refuse: number | 'hang' | null = null;
  onPeer: (peer: WebSocketPeer) => void = () => {};
  readonly #server = http.createServer((_request, response) => { response.writeHead(400).end(); });
  readonly #sockets = new Set<Socket>();
  private constructor() {
    this.#server.on('connection', (socket: Socket) => { this.#sockets.add(socket); socket.on('close', () => this.#sockets.delete(socket)); });
    this.#server.on('upgrade', (request: http.IncomingMessage, socket: Socket, head: Buffer) => {
      this.handshakes.push({ url: request.url ?? '', headers: request.headers });
      if (this.refuse === 'hang') return;
      if (this.refuse !== null) { socket.end(`HTTP/1.1 ${this.refuse} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); return; }
      const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}${GUID}`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      const peer = new WebSocketPeer(socket, head);
      this.peers.push(peer);
      this.onPeer(peer);
    });
  }
  static async start(): Promise<WebSocketServer> {
    const server = new WebSocketServer();
    server.#server.listen(0, '127.0.0.1');
    await once(server.#server, 'listening');
    return server;
  }
  get url(): string { return `ws://127.0.0.1:${(this.#server.address() as AddressInfo).port}`; }
  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
