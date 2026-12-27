import type { Clock } from '../../src/domain/ports.ts';
import type { FakeOAuth } from './fake-oauth.ts';
import type { VendorHost, VendorNet, VendorReply, VendorRequest } from './vendor-net.ts';

export interface GmailMessage { id: string; threadId: string; labels: Set<string>; receivedAt: number; raw: Buffer }
type Change = 'messagesAdded' | 'messagesDeleted' | 'labelsAdded' | 'labelsRemoved';
interface HistoryRecord { id: number; change: Change; message: { id: string; threadId: string; labelIds: string[] }; labelIds?: string[] }

/** Of a request as JSON. Google takes larger messages only at the upload address. */
const INLINE_MAX_BYTES = 6 * 1024 * 1024;
/** Of a message at the upload address, as the API description names it. */
const UPLOAD_MAX_BYTES = 36_700_160;
const LIST_EXCLUDES = ['TRASH', 'SPAM'];
const SYSTEM_LABELS = ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH', 'CATEGORY_UPDATES'];

/** One Gmail mailbox behind the Gmail API. The write routes check the scopes of the token. */
export class FakeGmail {
  readonly host: VendorHost;
  readonly address: string;
  readonly messages = new Map<string, GmailMessage>();
  /** Label id to name. */
  readonly labels = new Map<string, string>(SYSTEM_LABELS.map((name) => [name, name]));
  /** `messages.get?format=minimal` promises only id, thread and labels. True leaves out the other fields. */
  sparseMinimal = false;
  /** Upper limits of a page, below what the client asks for. */
  pageSize = { messages: 500, history: 500 };
  /** Changes the records of one history page before it is sent: repeat or reorder them. */
  shapeHistory: (records: object[]) => object[] = (records) => records;
  /** Messages sent and drafts made through the API, in order. */
  readonly sent: GmailMessage[] = [];
  readonly drafts: GmailMessage[] = [];
  /** How each entry of `sent` and `drafts` came, in one common order. */
  readonly ways: ('inline' | 'upload')[] = [];
  readonly #oauth: FakeOAuth;
  readonly #clock: Clock;
  #history: HistoryRecord[] = [];
  #historyId = 1000;
  #oldestHistoryId = 0;
  #sequence = 0;
  #pageTokensValid = true;

  private constructor(oauth: FakeOAuth, clock: Clock, address: string, host: VendorHost) {
    this.#oauth = oauth;
    this.#clock = clock;
    this.address = address;
    this.host = host;
  }
  static async start(net: VendorNet, oauth: FakeOAuth, clock: Clock, address = 'user@gmail.test'): Promise<FakeGmail> {
    let self: FakeGmail | null = null;
    const host = await net.host('https://gmail.googleapis.com', (request) => self!.#handle(request));
    self = new FakeGmail(oauth, clock, address, host);
    return self;
  }

  /** The position of the newest change, as a client would store it. */
  get historyId(): string { return String(this.#historyId); }
  /** Mail arrives. Without `threadId` it starts a thread. Ids look like the real ones: 16 hex digits. */
  deliver(source: string | Buffer, options: { labels?: string[]; receivedAt?: Date; threadId?: string } = {}): GmailMessage {
    this.#sequence += 1;
    const id = (0x18f0000000000000n + BigInt(this.#sequence)).toString(16);
    const message: GmailMessage = {
      id, threadId: options.threadId ?? id, labels: new Set(options.labels ?? ['INBOX', 'UNREAD']), receivedAt: Number(options.receivedAt ?? this.#clock.now()), raw: Buffer.from(source),
    };
    this.messages.set(id, message);
    this.#record('messagesAdded', message);
    return message;
  }
  addLabels(id: string, ...labels: string[]): void {
    const message = this.#message(id);
    for (const label of labels) message.labels.add(label);
    this.#record('labelsAdded', message, labels);
  }
  removeLabels(id: string, ...labels: string[]): void {
    const message = this.#message(id);
    for (const label of labels) message.labels.delete(label);
    this.#record('labelsRemoved', message, labels);
  }
  trash(id: string): void { this.addLabels(id, 'TRASH'); this.removeLabels(id, 'INBOX'); }
  /** Deletes for good. */
  remove(id: string): void {
    const message = this.#message(id);
    this.messages.delete(id);
    this.#record('messagesDeleted', message);
  }
  /** Every start id handed out so far is too old: `history.list` answers 404. */
  expireHistory(): void { this.#oldestHistoryId = ++this.#historyId; this.#history = []; }
  /** Page tokens handed out so far are refused with 400, but start ids stay valid. */
  expirePageTokens(): void { this.#pageTokensValid = false; }
  createLabel(name: string, id = `Label_${this.labels.size}`): string { this.labels.set(id, name); return id; }

  #message(id: string): GmailMessage {
    const message = this.messages.get(id);
    if (!message) throw new Error('no such message in the fake mailbox');
    return message;
  }
  #record(change: Change, message: GmailMessage, labelIds?: string[]): void {
    this.#historyId += 7;
    this.#history.push({ id: this.#historyId, change, message: { id: message.id, threadId: message.threadId, labelIds: [...message.labels] }, ...(labelIds ? { labelIds } : {}) });
  }

  #handle(request: VendorRequest): VendorReply {
    const { method, url, headers } = request;
    if (this.#oauth.mailboxOf(headers.authorization)?.toLowerCase() !== this.address.toLowerCase()) return failure(401, 'authError', 'UNAUTHENTICATED');
    if (method !== 'GET') return this.#write(request);
    const path = /^\/gmail\/v1\/users\/me\/(.+)$/.exec(url.pathname)?.[1] ?? '';
    const q = url.searchParams;
    if (path === 'profile') return { json: { emailAddress: this.address, messagesTotal: this.messages.size, threadsTotal: this.messages.size, historyId: String(this.#historyId) } };
    if (path === 'labels') return { json: { labels: [...this.labels].map(([id, name]) => ({ id, name, type: SYSTEM_LABELS.includes(id) ? 'system' : 'user' })) } };
    if (path === 'messages') return this.#list(q);
    if (path === 'history') return this.#listHistory(q);
    const id = /^messages\/([0-9a-f]+)$/.exec(path)?.[1];
    return id === undefined ? failure(404, 'notFound', 'NOT_FOUND') : this.#get(id, q);
  }

  #write({ method, url, headers, body, bytes }: VendorRequest): VendorReply {
    const upload = method === 'POST' ? /^\/upload\/gmail\/v1\/users\/me\/(messages\/send|drafts)$/.exec(url.pathname)?.[1] : undefined;
    if (upload !== undefined) return this.#upload(upload, url, headers, bytes);
    const path = method === 'POST' ? /^\/gmail\/v1\/users\/me\/(.+)$/.exec(url.pathname)?.[1] ?? '' : '';
    const action = /^messages\/([0-9a-f]+)\/(modify|trash)$/.exec(path);
    if (!action && path !== 'messages/send' && path !== 'drafts') return failure(404, 'notFound', 'NOT_FOUND');
    const scopes = action ? ['gmail.modify'] : ['gmail.modify', 'gmail.compose'];
    if (!this.#oauth.allows(headers.authorization, ...scopes)) return failure(403, 'insufficientPermissions', 'PERMISSION_DENIED');
    const bad = failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    if (bytes.length > INLINE_MAX_BYTES) return failure(413, 'uploadTooLarge', 'INVALID_ARGUMENT');
    let input: any = {};
    if (action?.[2] !== 'trash') {
      if (!/^application\/json\b/.test(headers['content-type'] ?? '')) return bad;
      try { input = JSON.parse(body); } catch { return bad; }
    }
    if (action) {
      const [, id = '', verb] = action;
      const message = this.messages.get(id);
      if (!message) return failure(404, 'notFound', 'NOT_FOUND');
      const [add, remove]: string[][] = verb === 'trash' ? [['TRASH'], ['INBOX']] : [input.addLabelIds ?? [], input.removeLabelIds ?? []];
      if ([...add!, ...remove!].some((label) => !this.labels.has(label))) return bad;
      const [added, removed] = [add!.filter((label) => !message.labels.has(label)), remove!.filter((label) => message.labels.has(label))];
      if (added.length > 0) this.addLabels(id, ...added);
      if (removed.length > 0) this.removeLabels(id, ...removed);
      return { json: { id, threadId: message.threadId, labelIds: [...message.labels] } };
    }
    const { raw, threadId } = path === 'drafts' ? input.message ?? {} : input;
    if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]+=*$/.test(raw)) return bad;
    return this.#take(path, Buffer.from(raw, 'base64url'), threadId, 'inline');
  }

  /** One `multipart/related` body: first the resource as JSON, then the message as it is. */
  #upload(path: string, url: URL, headers: VendorRequest['headers'], bytes: Buffer): VendorReply {
    const bad = failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    if (!this.#oauth.allows(headers.authorization, 'gmail.modify', 'gmail.compose')) return failure(403, 'insufficientPermissions', 'PERMISSION_DENIED');
    if (url.search !== '?uploadType=multipart') return bad;
    const boundary = /^multipart\/related\b.*;\s*boundary="?([^";]+)"?/i.exec(headers['content-type'] ?? '')?.[1];
    const parts = boundary === undefined ? null : readRelated(bytes, boundary);
    if (parts?.length !== 2 || !/^application\/json\b/i.test(parts[0]!.type) || !/^message\/rfc822\b/i.test(parts[1]!.type)) return bad;
    if (parts[1]!.content.length > UPLOAD_MAX_BYTES) return failure(413, 'uploadTooLarge', 'INVALID_ARGUMENT');
    let input: any;
    try { input = JSON.parse(parts[0]!.content.toString('utf8')); } catch { return bad; }
    const { raw, threadId } = path === 'drafts' ? input.message ?? {} : input;
    return raw !== undefined || parts[1]!.content.length === 0 ? bad : this.#take(path, Buffer.from(parts[1]!.content), threadId, 'upload');
  }

  #take(path: string, source: Buffer, threadId: string | undefined, way: 'inline' | 'upload'): VendorReply {
    if (threadId !== undefined && ![...this.messages.values()].some((m) => m.threadId === threadId)) return failure(404, 'notFound', 'NOT_FOUND');
    const message = this.deliver(source, { labels: [path === 'drafts' ? 'DRAFT' : 'SENT'], ...(threadId === undefined ? {} : { threadId }) });
    const answer = { id: message.id, threadId: message.threadId, labelIds: [...message.labels] };
    (path === 'drafts' ? this.drafts : this.sent).push(message);
    this.ways.push(way);
    return { json: path === 'drafts' ? { id: `r${message.id}`, message: answer } : answer };
  }

  #list(q: URLSearchParams): VendorReply {
    const after = /^after:(\d+)$/.exec(q.get('q') ?? 'after:0');
    if (!after) return failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    const labels = q.getAll('labelIds');
    if (labels.some((label) => !this.labels.has(label))) return failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    const found = [...this.messages.values()]
      .filter((m) => labels.every((label) => m.labels.has(label)) && !LIST_EXCLUDES.some((label) => m.labels.has(label)) && m.receivedAt >= Number(after[1]) * 1000)
      .sort((a, b) => b.receivedAt - a.receivedAt || (a.id < b.id ? 1 : -1));
    // A real page token names a position in the mailbox, so mail that arrives between two pages moves nothing.
    const token = q.get('pageToken');
    const start = token === null ? 0 : found.findIndex((m) => `${String(m.receivedAt).padStart(15, '0')}.${m.id}` < token);
    const size = Math.min(Number(q.get('maxResults') ?? 100), 500, this.pageSize.messages);
    const page = start < 0 ? [] : found.slice(start, start + size);
    const last = page.at(-1);
    const more = last !== undefined && start + size < found.length;
    return { json: {
      ...(page.length > 0 ? { messages: page.map((m) => ({ id: m.id, threadId: m.threadId })) } : {}),
      ...(more ? { nextPageToken: `${String(last.receivedAt).padStart(15, '0')}.${last.id}` } : {}), resultSizeEstimate: found.length,
    } };
  }

  #listHistory(q: URLSearchParams): VendorReply {
    const start = Number(q.get('startHistoryId') ?? NaN);
    if (!Number.isSafeInteger(start)) return failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    if (start < this.#oldestHistoryId) return failure(404, 'notFound', 'NOT_FOUND');
    const token = q.get('pageToken');
    if (token !== null && !this.#pageTokensValid) return failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    const label = q.get('labelId');
    const types = q.getAll('historyTypes');
    const names: Record<Change, string> = { messagesAdded: 'messageAdded', messagesDeleted: 'messageDeleted', labelsAdded: 'labelAdded', labelsRemoved: 'labelRemoved' };
    const from = token === null ? start : Number(token.replace(/^h/, ''));
    const found = this.#history.filter((r) => r.id > from && (label === null || r.message.labelIds.includes(label)) && (types.length === 0 || types.includes(names[r.change])));
    const size = Math.min(Number(q.get('maxResults') ?? 100), 500, this.pageSize.history);
    const page = found.slice(0, size);
    const records = this.shapeHistory(page.map((r) => ({
      id: String(r.id), messages: [{ id: r.message.id, threadId: r.message.threadId }], [r.change]: [{ message: r.message, ...(r.labelIds ? { labelIds: r.labelIds } : {}) }],
    })));
    return { json: { ...(records.length > 0 ? { history: records } : {}), ...(found.length > size ? { nextPageToken: `h${page.at(-1)!.id}` } : {}), historyId: String(this.#historyId) } };
  }

  #get(id: string, q: URLSearchParams): VendorReply {
    const message = this.messages.get(id);
    if (!message) return failure(404, 'notFound', 'NOT_FOUND');
    const format = q.get('format') ?? 'full';
    const base = { id, threadId: message.threadId, labelIds: [...message.labels] };
    const rest = { historyId: String(this.#historyId), internalDate: String(message.receivedAt), sizeEstimate: message.raw.length };
    let answer: Record<string, unknown>;
    if (format === 'minimal') answer = this.sparseMinimal ? base : { ...base, ...rest };
    else if (format === 'raw') answer = { ...base, ...rest, raw: message.raw.toString('base64url') };
    else if (format === 'full') answer = { ...base, ...rest, payload: { mimeType: 'text/plain' } };
    else return failure(400, 'invalidArgument', 'INVALID_ARGUMENT');
    const mask = q.get('fields')?.split(',').map((field) => field.trim());
    return { json: mask ? Object.fromEntries(Object.entries(answer).filter(([name]) => mask.includes(name))) : answer };
  }
}

/** The parts between the delimiters, with their type. Null if the closing one is missing. */
function readRelated(bytes: Buffer, boundary: string): { type: string; content: Buffer }[] | null {
  const parts: { type: string; content: Buffer }[] = [];
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const all = Buffer.concat([Buffer.from('\r\n'), bytes]);
  let at = all.indexOf(delimiter);
  while (at >= 0) {
    const start = at + delimiter.length;
    if (all.subarray(start, start + 2).toString() === '--') return parts;
    const head = all.indexOf('\r\n\r\n', start);
    const next = all.indexOf(delimiter, start);
    if (head < 0 || next < head) return null;
    parts.push({ type: /^content-type:\s*(.+)$/im.exec(all.subarray(start, head).toString('latin1'))?.[1]?.trim() ?? '', content: all.subarray(head + 4, next) });
    at = next;
  }
  return null;
}

/** An error in the format of Google's APIs. */
export function failure(status: number, reason: string, state: string, message = 'fixture error'): VendorReply {
  return { status, json: { error: { code: status, message, status: state, errors: [{ message, domain: 'global', reason }] } } };
}
export const gmailRateLimited = (reason: 'rateLimitExceeded' | 'userRateLimitExceeded' = 'userRateLimitExceeded'): VendorReply => failure(403, reason, 'PERMISSION_DENIED');
export const gmailApiDisabled = (): VendorReply => failure(403, 'accessNotConfigured', 'PERMISSION_DENIED');
