import { randomUUID } from 'node:crypto';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { Clock, SocketConnection, SocketConnector } from '../../src/domain/ports.ts';
import { readFrame, writeFrame, type WireFrame } from './feishu-frames.ts';
import type { VendorHost, VendorNet, VendorReply, VendorRequest } from './vendor-net.ts';

export const FEISHU_APP = { app_id: 'cli_fixtureapp0001', app_secret: 'fixtureAppSecret0001abcd' };
const HOUR = 60 * 60 * 1000;
export interface FeishuNode { tag: string; text?: string; href?: string; user_id?: string; language?: string; style?: string[] }
export interface FeishuSent { chat: string; uuid: string | null; paragraphs: FeishuNode[][]; text: string; at: number }
export interface FeishuEvent { message_id: string; event_id: string; body: Record<string, unknown> }
export interface FeishuAck { code: number; headers: Record<string, string>; at: number }
interface Resource { message: string; key: string; type: 'file' | 'image'; bytes: Uint8Array }

/** The server's end of one long connection. */
export class FeishuLink implements SocketConnection {
  readonly frames: WireFrame[] = [];
  readonly service: number;
  /** Answers pings. Turn it off for a connection that has died without a word. */
  answersPings = true;
  /** Sent with the next pong. */
  nextConfig: Record<string, number> | null = null;
  closed = false;
  onFrame: (frame: WireFrame) => void = () => {};
  readonly #waiting: ((message: Uint8Array | null) => void)[] = [];
  readonly #messages: Uint8Array[] = [];
  constructor(service: number, signal: AbortSignal) { this.service = service; signal.addEventListener('abort', () => this.close(), { once: true }); }

  receive(): Promise<Uint8Array | null> {
    const next = this.#messages.shift();
    if (next !== undefined) return Promise.resolve(next);
    return this.closed ? Promise.resolve(null) : new Promise((resolve) => { this.#waiting.push(resolve); });
  }
  send(message: Uint8Array): void {
    if (this.closed) return;
    const frame = readFrame(message);
    this.frames.push(frame);
    if (frame.method === 0 && frame.headers['type'] === 'ping' && this.answersPings) {
      const payload = Buffer.from(this.nextConfig ? JSON.stringify(this.nextConfig) : '');
      this.nextConfig = null;
      this.push(writeFrame({ seq: 0n, log: 0n, service: this.service, method: 0, headers: { type: 'pong' }, payload }));
    }
    this.onFrame(frame);
  }
  close(): void { this.closed = true; for (const wake of this.#waiting.splice(0)) wake(null); }
  /** From the server. Any bytes, also no frame at all. */
  push(message: Uint8Array): void {
    if (this.closed) return;
    const wake = this.#waiting.shift();
    if (wake) wake(message); else this.#messages.push(message);
  }
}

/** The self-built app of one tenant: endpoint, long connection, token, bot, messages and files. */
export class FakeFeishu {
  readonly host: VendorHost;
  readonly #clock: Clock;
  readonly #brand: string;
  readonly app = { ...FEISHU_APP, openId: 'ou_bot0000000001', name: 'Mail bot' };
  /** The answer of the endpoint. */
  endpoint = { code: 0, msg: 'ok', config: { PingInterval: 120, ReconnectCount: 3, ReconnectInterval: 120, ReconnectNonce: 30 } as Record<string, number> };
  /** Host of the next socket address, for the check of the product. */
  socketAddress: (ticket: string) => string;
  /** Refuses the handshake. */
  refuseSocket = false;
  readonly links: FeishuLink[] = [];
  readonly sent: FeishuSent[] = [];
  /** Tokens that were given out, with their end. Remove one to make it invalid early. */
  readonly tokens = new Map<string, number>();
  readonly resources: Resource[] = [];
  readonly #tickets = new Set<string>();
  readonly #uuids = new Map<string, { at: number; id: string }>();
  readonly #acks = new Map<string, FeishuAck[]>();
  #sequence = 0;

  private constructor(host: VendorHost, clock: Clock, brand: string) {
    this.host = host; this.#clock = clock; this.#brand = brand;
    this.socketAddress = (ticket) => `wss://msg-frontier.${brand}/ws/v2?fpid=493&aid=552564&device_id=7&access_key=${ticket}&service_id=33554678&ticket=${ticket}`;
  }
  static async start(net: VendorNet, clock: Clock, brand: 'feishu.cn' | 'larksuite.com' = 'feishu.cn'): Promise<FakeFeishu> {
    let fake: FakeFeishu;
    const host = await net.host(`https://open.${brand}`, (request) => fake.#answer(request));
    fake = new FakeFeishu(host, clock, brand);
    return fake;
  }

  /** Pass as `sockets` to the engine. Takes only an address that the endpoint gave out, once. */
  readonly sockets: SocketConnector = async ({ url }, signal) => {
    signal.throwIfAborted();
    const ticket = new URL(url).searchParams.get('ticket') ?? '';
    if (!this.#tickets.delete(ticket) || this.refuseSocket) throw new MailtrixError('network_error', 'the connection failed');
    const link = new FeishuLink(Number(new URL(url).searchParams.get('service_id')), signal);
    link.onFrame = (frame) => {
      const id = frame.headers['message_id'];
      if (frame.method !== 1 || id === undefined) return;
      this.#acks.set(id, [...this.#acks.get(id) ?? [], { code: (JSON.parse(frame.payload.toString('utf8')) as { code: number }).code, headers: frame.headers, at: this.#clock.now().getTime() }]);
    };
    this.links.push(link);
    return link;
  };
  /** The connection that is open now. */
  get link(): FeishuLink {
    const link = this.links.findLast(({ closed }) => !closed);
    if (!link) throw new Error('the app has no open connection');
    return link;
  }
  /** Every answer to the frames with this id. */
  acks(frameId: string): FeishuAck[] { return this.#acks.get(frameId) ?? []; }
  texts(chat = 'oc_private0001'): string[] { return this.sent.filter((one) => one.chat === chat).map(({ text }) => text); }

  /** Builds an event without sending it. */
  event({ text, content, from = 'ou_user0000000001', chat = 'oc_private0001', type = 'text', group = false, senderType = 'user', message = {}, appId = this.app.app_id, date }: {
    text?: string; content?: unknown; from?: string; chat?: string; type?: string; group?: boolean; senderType?: string; message?: Record<string, unknown>; appId?: string; date?: Date;
  } = {}): FeishuEvent {
    const message_id = String(message['message_id'] ?? `om_${randomUUID().replaceAll('-', '')}`);
    const event_id = randomUUID().replaceAll('-', '');
    const at = String((date ?? this.#clock.now()).getTime());
    return {
      message_id, event_id, body: {
        schema: '2.0', header: { event_id, token: '', create_time: at, event_type: 'im.message.receive_v1', tenant_key: 'tenant', app_id: appId },
        event: {
          sender: { sender_id: { union_id: 'on_union', user_id: null, open_id: from }, sender_type: senderType, tenant_key: 'tenant' },
          message: { message_id, create_time: at, update_time: at, chat_id: chat, chat_type: group ? 'group' : 'p2p', message_type: type, content: JSON.stringify(content ?? { text: text ?? '' }), ...message },
        },
      },
    };
  }
  /** The frames of an event, in as many parts as asked for. */
  frames(body: unknown, { parts = 1, type = 'event', id = randomUUID() }: { parts?: number; type?: string; id?: string } = {}): { id: string; frames: Buffer[] } {
    const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const size = Math.ceil(payload.length / parts);
    return {
      id, frames: Array.from({ length: parts }, (_, seq) => writeFrame({
        seq: BigInt(++this.#sequence), log: 1n, service: 33554678, method: 1, headers: { type, message_id: id, sum: String(parts), seq: String(seq), trace_id: 'trace' }, payload: payload.subarray(seq * size, (seq + 1) * size),
      })),
    };
  }
  /** Pushes an event over the open connection and returns the id of its frames, for `acks`. */
  push(event: Pick<FeishuEvent, 'body'>, options: Parameters<FakeFeishu['frames']>[1] = {}): string {
    const { id, frames } = this.frames(event.body, options);
    for (const frame of frames) this.link.push(frame);
    return id;
  }
  /** What a user writes, in one go. */
  say(text: string, options: Omit<NonNullable<Parameters<FakeFeishu['event']>[0]>, 'text'> = {}): string { return this.push(this.event({ ...options, text })); }
  /** Bytes of a file that a message holds. */
  resource(message: string, key: string, bytes: Uint8Array, type: 'file' | 'image' = 'file'): void { this.resources.push({ message, key, bytes, type }); }

  #answer(request: VendorRequest): VendorReply {
    const { pathname, searchParams } = request.url;
    const body = request.method === 'POST' ? JSON.parse(request.body || '{}') as Record<string, unknown> : {};
    if (pathname === '/callback/ws/endpoint') {
      if (body['AppID'] !== this.app.app_id || body['AppSecret'] !== this.app.app_secret) return { json: { code: 514, msg: 'auth failed' } };
      if (this.endpoint.code !== 0) return { json: { code: this.endpoint.code, msg: this.endpoint.msg } };
      const ticket = randomUUID();
      this.#tickets.add(ticket);
      return { json: { code: 0, msg: 'ok', data: { URL: this.socketAddress(ticket), ClientConfig: this.endpoint.config } } };
    }
    if (pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      if (body['app_id'] !== this.app.app_id || body['app_secret'] !== this.app.app_secret) return { json: { code: 10014, msg: 'app secret invalid' } };
      const token = `t-${randomUUID()}`;
      this.tokens.set(token, this.#clock.now().getTime() + 2 * HOUR);
      return { json: { code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 } };
    }
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if ((this.tokens.get(token) ?? 0) <= this.#clock.now().getTime()) return { status: 400, json: { code: 99991663, msg: 'Invalid access token for authorization' } };
    if (pathname === '/open-apis/bot/v3/info') return { json: { code: 0, msg: 'ok', bot: { activate_status: 2, app_name: this.app.name, avatar_url: '', ip_white_list: [], open_id: this.app.openId } } };
    if (pathname === '/open-apis/im/v1/messages' && request.method === 'POST' && searchParams.get('receive_id_type') === 'chat_id') return this.#take(body);
    const resource = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(pathname);
    if (resource) {
      const found = this.resources.find(({ message, key, type }) => message === resource[1] && key === resource[2] && type === searchParams.get('type'));
      return found ? { headers: { 'content-type': 'application/octet-stream' }, body: found.bytes } : { status: 400, json: { code: 234003, msg: 'File not in msg.' } };
    }
    return { status: 404, json: { code: 404, msg: 'not found' } };
  }

  #take({ receive_id, msg_type, content, uuid }: Record<string, unknown>): VendorReply {
    const now = this.#clock.now().getTime();
    const seen = this.#uuids.get(String(uuid));
    if (uuid !== undefined && seen && seen.at > now - HOUR) return { json: { code: 0, msg: 'success', data: { message_id: seen.id } } };
    if (msg_type !== 'post' || typeof content !== 'string') return { status: 400, json: { code: 230001, msg: 'invalid request param' } };
    if (Buffer.byteLength(content) > 30 * 1024) return { status: 400, json: { code: 230025, msg: 'message content reaches its limit' } };
    if (typeof uuid === 'string' && uuid.length > 50) return { status: 400, json: { code: 230001, msg: 'invalid uuid' } };
    const post = Object.values(JSON.parse(content) as Record<string, { title?: string; content: FeishuNode[][] }>)[0]!;
    const id = `om_${randomUUID().replaceAll('-', '')}`;
    if (typeof uuid === 'string') this.#uuids.set(uuid, { at: now, id });
    const text = [...(post.title ? [post.title] : []), ...post.content.map((line) => line.map((node) => node.text ?? '').join(''))].join('\n');
    this.sent.push({ chat: String(receive_id), uuid: typeof uuid === 'string' ? uuid : null, paragraphs: post.content, text, at: now });
    return { json: { code: 0, msg: 'success', data: { message_id: id } } };
  }
}
