import { simpleParser, type AddressObject } from 'mailparser';
import type { Clock } from '../../src/domain/ports.ts';
import type { FakeOAuth } from './fake-oauth.ts';
import type { VendorHost, VendorNet, VendorReply, VendorRequest } from './vendor-net.ts';

export interface GraphFolder { id: string; name: string; parentId: string | null; wellKnown: string | null }
export interface GraphMessage {
  id: string; conversationId: string; folderId: string; receivedAt: number; isRead: boolean; flagged: boolean; isDraft: boolean; raw: Buffer; categories: string[];
  /** Grows with every change and is part of the ETag. */
  version: number;
  /** What Graph shows of a message that it took as MIME. Null for one that arrived. */
  content: GraphContent | null;
}
interface GraphAddress { emailAddress: { name: string; address: string } }
export interface GraphContent {
  subject: string; body: { contentType: 'text' | 'html'; content: string };
  from: GraphAddress; sender: GraphAddress; toRecipients: GraphAddress[]; ccRecipients: GraphAddress[]; bccRecipients: GraphAddress[];
  /** Those of the MIME, then those that were added. */
  attachments: GraphAttachment[];
}
export interface GraphAttachment { id: string; name: string; contentType: string; bytes: Buffer; way: 'mime' | 'inline' | 'session' }
interface UploadSession { messageId: string; name: string; contentType: string; size: number; received: Buffer[]; next: number; origin: string }
type DeltaItem = Record<string, unknown> & { id: string };
interface DeltaEvent { sequence: number; folderId: string; item: DeltaItem }
type DeltaToken = { folderId: string; select: string[] | null } & ({ kind: 'listing'; ids: string[]; offset: number; sequence: number } | { kind: 'changes'; sequence: number });

const ORIGIN = 'https://graph.microsoft.com';
const UPLOAD_ORIGINS = ['https://outlook.office.com', 'https://outlook.office365.com'];
const DEFAULT_PAGE = 10;
/** A request body, and also a piece of a file, can have this many bytes at most. */
const BODY_MAX_BYTES = 4 * 1024 * 1024;

/** One Outlook mailbox behind Microsoft Graph. The write routes check the scopes of the token. */
export class FakeGraph {
  readonly host: VendorHost;
  readonly address: string;
  readonly folders = new Map<string, GraphFolder>();
  readonly messages = new Map<string, GraphMessage>();
  /** Upper limit of a delta page, below what the client prefers. */
  deltaPageSize = 100;
  /** The two documented forms of a link. Path words come in lower case, as in Microsoft's examples. */
  linkForm: 'parentheses' | 'segments' = 'parentheses';
  /** True: a move gives the message a new id, as if immutable ids were not supported. */
  idsChangeOnMove = false;
  /** Changes a finished delta answer: repeat items, replace a link. */
  shapeDelta: (answer: { value: DeltaItem[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }, folderId: string) => object = (answer) => answer;
  /** Messages sent and drafts made through the API, in order. */
  readonly sent: GraphMessage[] = [];
  readonly drafts: GraphMessage[] = [];
  /** Files below this many bytes have to go in one request, and all others through an upload session. */
  sessionMinBytes = 3_000_000;
  /** Where the next upload session lies. Both real origins have a host here. */
  uploadOrigin = UPLOAD_ORIGINS[0]!;
  /** The hosts that take the pieces of a file, by origin. */
  readonly uploads = new Map<string, VendorHost>();
  /** What Exchange makes of a body that it takes. */
  rewriteBody: (type: 'text' | 'html', content: string) => string = (type, content) => (type === 'text' ? content : `<html><head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>${/<body[^>]*>([^]*)<\/body>/i.exec(content)?.[1] ?? content}</body></html>`);
  /** Upper limit of a page of attachments. */
  attachmentPageSize = 100;
  readonly inbox: GraphFolder;
  readonly #oauth: FakeOAuth;
  readonly #clock: Clock;
  readonly #tokens = new Map<string, DeltaToken>();
  readonly #sessions = new Map<string, UploadSession>();
  readonly #expired = new Map<string, 'gone' | 'syncStateNotFound'>();
  #events: DeltaEvent[] = [];
  #sequence = 0;
  #ids = 0;

  private constructor(oauth: FakeOAuth, clock: Clock, address: string, host: VendorHost) {
    this.#oauth = oauth;
    this.#clock = clock;
    this.address = address;
    this.host = host;
    this.inbox = this.createFolder('Inbox', null, 'inbox');
    this.createFolder('Deleted Items', null, 'deleteditems');
    this.createFolder('Junk Email', null, 'junkemail');
    this.createFolder('Archive', null, 'archive');
  }
  static async start(net: VendorNet, oauth: FakeOAuth, clock: Clock, address = 'user@outlook.test'): Promise<FakeGraph> {
    let self: FakeGraph | null = null;
    const host = await net.host(ORIGIN, (request) => self!.#handle(request));
    self = new FakeGraph(oauth, clock, address, host);
    for (const origin of UPLOAD_ORIGINS) self.uploads.set(origin, await net.host(origin, (request) => self!.#takePiece(request)));
    return self;
  }

  createFolder(name: string, parentId: string | null = null, wellKnown: string | null = null): GraphFolder {
    // Real ids contain characters that need escaping in a path.
    const folder = { id: `AQMk+${++this.#ids}/folder==`, name, parentId, wellKnown };
    this.folders.set(folder.id, folder);
    return folder;
  }
  /** The folder with this well-known name, made if it is missing. `Sent Items` and `Drafts` exist only after their first use. */
  wellKnown(name: string, title = name): GraphFolder { return this.#folder(name) ?? this.createFolder(title, null, name); }
  deleteFolder(id: string): void {
    for (const message of [...this.messages.values()]) if (message.folderId === id) this.messages.delete(message.id);
    this.folders.delete(id);
  }

  deliver(source: string | Buffer, options: { folderId?: string; receivedAt?: Date; conversationId?: string; isRead?: boolean; flagged?: boolean; isDraft?: boolean; categories?: string[] } = {}): GraphMessage {
    const id = `AAkA+${++this.#ids}/msg=`;
    const message: GraphMessage = {
      id, conversationId: options.conversationId ?? `conv-${id}`, folderId: options.folderId ?? this.inbox.id, receivedAt: Number(options.receivedAt ?? this.#clock.now()),
      isRead: options.isRead ?? false, flagged: options.flagged ?? false, isDraft: options.isDraft ?? false, raw: Buffer.from(source),
      categories: options.categories ?? [], version: 0, content: null,
    };
    this.messages.set(id, message);
    this.#event(message.folderId, this.#properties(message));
    return message;
  }
  /** The change feed names only the changed field, as Graph may do. */
  update(id: string, change: { isRead?: boolean; flagged?: boolean; categories?: string[] }): void {
    const message = this.#message(id);
    Object.assign(message, change);
    message.version += 1;
    this.#event(message.folderId, { id, ...(change.isRead === undefined ? {} : { isRead: change.isRead }), ...(change.flagged === undefined ? {} : { flag: flagOf(message) }), ...(change.categories === undefined ? {} : { categories: change.categories }) });
  }
  /** Somebody changes a draft in the mailbox. */
  edit(id: string, change: (content: GraphContent) => void): void {
    const message = this.#message(id);
    change(message.content!);
    message.version += 1;
    this.#event(message.folderId, this.#properties(message));
  }
  /** Returns the message as it is afterwards. */
  move(id: string, folderId: string): GraphMessage {
    const message = this.#message(id);
    this.#event(message.folderId, { id, '@removed': { reason: 'deleted' } });
    message.folderId = folderId;
    message.version += 1;
    if (this.idsChangeOnMove) {
      this.messages.delete(id);
      message.id = `AAkA+${++this.#ids}/msg=`;
      this.messages.set(message.id, message);
    }
    this.#event(folderId, this.#properties(message));
    return message;
  }
  remove(id: string): void {
    const message = this.#message(id);
    this.messages.delete(id);
    this.#event(message.folderId, { id, '@removed': { reason: 'deleted' } });
  }
  /** Every link handed out so far, or those of one folder, is refused: 410, or 400 with `syncStateNotFound`. */
  expireDelta(style: 'gone' | 'syncStateNotFound' = 'gone', folderId?: string): void {
    for (const [name, token] of this.#tokens) if (folderId === undefined || token.folderId === folderId) { this.#tokens.delete(name); this.#expired.set(name, style); }
  }
  link(folderId: string, query: string): string {
    const id = encodeURIComponent(folderId);
    return this.linkForm === 'parentheses' ? `${ORIGIN}/v1.0/me/mailfolders('${id}')/messages/delta?${query}` : `${ORIGIN}/v1.0/me/mailFolders/${id}/messages/delta?${query}`;
  }

  #message(id: string): GraphMessage {
    const message = this.messages.get(id);
    if (!message) throw new Error('no such message in the fake mailbox');
    return message;
  }
  #event(folderId: string, item: DeltaItem): void { this.#events.push({ sequence: ++this.#sequence, folderId, item }); }
  #properties(message: GraphMessage): DeltaItem {
    return {
      '@odata.etag': `W/"${message.id}.${message.version}"`, id: message.id, conversationId: message.conversationId, parentFolderId: message.folderId, isRead: message.isRead,
      isDraft: message.isDraft, categories: message.categories, flag: flagOf(message), receivedDateTime: new Date(message.receivedAt).toISOString().replace(/\.\d+Z$/, 'Z'),
    };
  }

  #handle(request: VendorRequest): VendorReply | Promise<VendorReply> {
    const { method, url, headers } = request;
    if (this.#oauth.mailboxOf(headers.authorization)?.toLowerCase() !== this.address.toLowerCase()) return graphFailure(401, 'InvalidAuthenticationToken');
    if (method !== 'GET') return this.#write(request);
    const q = url.searchParams;
    const path = /^\/v1\.0\/me\/(.+)$/i.exec(url.pathname)?.[1] ?? '';
    const delta = /^mailfolders(?:\('([^/]+)'\)|\/([^/]+))\/messages\/delta$/i.exec(path);
    if (delta) return this.#delta(decodeURIComponent(delta[1] ?? delta[2]!), q, headers['prefer']);
    if (/^mailfolders$/i.test(path)) return this.#listFolders(null, url);
    const children = /^mailfolders\/([^/]+)\/childfolders$/i.exec(path);
    if (children) { const parent = this.#folder(decodeURIComponent(children[1]!)); return parent ? this.#listFolders(parent.id, url) : graphFailure(404, 'ErrorItemNotFound'); }
    const folder = /^mailfolders\/([^/]+)$/i.exec(path);
    if (folder) { const found = this.#folder(decodeURIComponent(folder[1]!)); return found ? { json: this.#folderJson(found) } : graphFailure(404, 'ErrorItemNotFound'); }
    const message = /^messages\/([^/]+)(\/\$value|\/attachments)?$/i.exec(path);
    const found = message ? this.messages.get(decodeURIComponent(message[1]!)) : undefined;
    if (!found) return graphFailure(404, 'ErrorItemNotFound');
    if (message![2] === '/attachments') return this.#listAttachments(found, url);
    if (message![2]) return { headers: { 'content-type': 'text/plain' }, body: found.raw };
    return { json: select(this.#details(found), q.get('$select')?.split(',') ?? null) };
  }

  async #write({ method, url, headers, body, bytes }: VendorRequest): Promise<VendorReply> {
    const path = /^\/v1\.0\/me\/(.+)$/.exec(url.pathname)?.[1] ?? '';
    const [, id, verb] = /^messages\/([^/]+)(?:\/(move|permanentDelete|send|attachments|attachments\/createUploadSession))?$/.exec(path) ?? [];
    const known = method === 'PATCH' || method === 'DELETE' ? id !== undefined && verb === undefined : method === 'POST' && (path === 'sendMail' || path === 'messages' || verb !== undefined);
    if (!known) return graphFailure(404, 'ResourceNotFound');
    if (!this.#oauth.allows(headers.authorization, path === 'sendMail' || verb === 'send' ? 'Mail.Send' : 'Mail.ReadWrite')) return graphFailure(403, 'ErrorAccessDenied');
    if (bytes.length > BODY_MAX_BYTES) return graphFailure(413, 'RequestEntityTooLarge');
    if (id === undefined) {
      if (!/^text\/plain\b/.test(headers['content-type'] ?? '') || !/^[A-Za-z0-9+/\s]+=*\s*$/.test(body)) return graphFailure(400, 'ErrorMimeContentInvalidBase64String');
      const draft = path === 'messages';
      const folder = draft ? this.wellKnown('drafts', 'Drafts') : this.wellKnown('sentitems', 'Sent Items');
      const source = Buffer.from(body, 'base64');
      const content = await this.#read(source);
      const message = this.deliver(source, { folderId: folder.id, isDraft: draft, isRead: true });
      message.content = content;
      (draft ? this.drafts : this.sent).push(message);
      return draft ? { status: 201, json: this.#details(message) } : { status: 202, body: '' };
    }
    const message = this.messages.get(decodeURIComponent(id));
    if (!message) return graphFailure(404, 'ErrorItemNotFound');
    if (verb === 'send') {
      if (!message.isDraft) return graphFailure(400, 'ErrorInvalidRequest');
      message.isDraft = false;
      this.sent.push(this.move(message.id, this.wellKnown('sentitems', 'Sent Items').id));
      return { status: 202, body: '' };
    }
    if (method === 'DELETE' || verb === 'permanentDelete') { this.remove(message.id); return { status: 204, body: '' }; }
    let input: any;
    try { input = JSON.parse(body); } catch { return graphFailure(400, 'BadRequest'); }
    if (!/^application\/json\b/.test(headers['content-type'] ?? '')) return graphFailure(415, 'UnsupportedMediaType');
    if (verb === 'move') {
      const folder = this.#folder(String(input.destinationId));
      return folder ? { status: 201, json: this.#properties(this.move(message.id, folder.id)) } : graphFailure(404, 'ErrorItemNotFound');
    }
    if (verb !== undefined) return verb === 'attachments' ? this.#attach(message, input) : this.#openSession(message, input.AttachmentItem);
    if (headers['if-match'] !== undefined && headers['if-match'] !== this.#properties(message)['@odata.etag']) return graphFailure(412, 'ErrorIrresolvableConflict');
    if (!Array.isArray(input.categories) || Object.keys(input).length !== 1) return graphFailure(400, 'BadRequest');
    this.update(message.id, { categories: input.categories });
    return { json: this.#properties(message) };
  }

  async #read(source: Buffer): Promise<GraphContent> {
    const mail = await simpleParser(source);
    const people = (list: AddressObject | AddressObject[] | undefined) => [list ?? []].flat().flatMap(({ value }) => value).map(({ name, address }) => ({ emailAddress: { name: name || address || '', address: address ?? '' } }));
    const [from = { emailAddress: { name: this.address, address: this.address } }] = people(mail.from);
    const type = mail.html === false ? 'text' : 'html';
    return {
      subject: mail.subject ?? '', body: { contentType: type, content: this.rewriteBody(type, mail.html || (mail.text ?? '')) }, from, sender: structuredClone(from),
      toRecipients: people(mail.to), ccRecipients: people(mail.cc), bccRecipients: people(mail.bcc),
      attachments: mail.attachments.map((a) => ({ id: this.#attachmentId(), name: a.filename ?? '', contentType: a.contentType, bytes: a.content, way: 'mime' as const })),
    };
  }
  #details(message: GraphMessage): DeltaItem {
    if (!message.content) return this.#properties(message);
    const { attachments, ...content } = message.content;
    return { ...this.#properties(message), ...content, hasAttachments: attachments.length > 0 };
  }

  #attachmentId(): string { return `AAkA+${++this.#ids}/att=`; }
  /** The size counts the envelope too, as in Exchange, so it is not that of the file. */
  #attachmentJson({ id, name, contentType, bytes }: GraphAttachment): DeltaItem {
    return { '@odata.type': '#microsoft.graph.fileAttachment', id, name, contentType, size: bytes.length + 154, isInline: false };
  }
  #listAttachments(message: GraphMessage, url: URL): VendorReply {
    const q = url.searchParams;
    const all = message.content?.attachments ?? [];
    const skip = Number(q.get('$skip') ?? 0);
    const top = Math.min(Number(q.get('$top') ?? this.attachmentPageSize), this.attachmentPageSize);
    const fields = q.get('$select')?.split(',') ?? null;
    const next = new URL(url);
    next.searchParams.set('$skip', String(skip + top));
    const value = all.slice(skip, skip + top).map((a) => select({ ...this.#attachmentJson(a), contentBytes: a.bytes.toString('base64') }, fields));
    return { json: { value, ...(all.length > skip + top ? { '@odata.nextLink': next.href } : {}) } };
  }
  #add(message: GraphMessage, attachment: Omit<GraphAttachment, 'id'>): GraphAttachment {
    const added = { id: this.#attachmentId(), ...attachment };
    this.edit(message.id, (content) => { content.attachments.push(added); });
    return added;
  }
  #attach(message: GraphMessage, input: any): VendorReply {
    if (input['@odata.type'] !== '#microsoft.graph.fileAttachment' || typeof input.name !== 'string' || typeof input.contentBytes !== 'string' || !message.isDraft || !message.content) return graphFailure(400, 'BadRequest');
    const bytes = Buffer.from(input.contentBytes, 'base64');
    if (bytes.length >= this.sessionMinBytes) return graphFailure(413, 'ErrorAttachmentSizeLimitExceeded');
    return { status: 201, json: this.#attachmentJson(this.#add(message, { name: input.name, contentType: input.contentType ?? 'application/octet-stream', bytes, way: 'inline' })) };
  }
  #openSession(message: GraphMessage, item: any): VendorReply {
    if (item?.attachmentType !== 'file' || typeof item.name !== 'string' || !Number.isSafeInteger(item.size) || !message.isDraft || !message.content) return graphFailure(400, 'BadRequest');
    if (item.size < this.sessionMinBytes) return graphFailure(400, 'ErrorAttachmentSizeShouldNotBeLessThanMinimumSize');
    const token = `session-${++this.#ids}`;
    this.#sessions.set(token, { messageId: message.id, name: item.name, contentType: item.contentType ?? 'application/octet-stream', size: item.size, received: [], next: 0, origin: this.uploadOrigin });
    const uploadUrl = `${this.uploadOrigin}/api/v2.0/Users('me@fixture')/Messages('${encodeURIComponent(message.id)}')/AttachmentSessions('${token}')?authtoken=secret-${token}`;
    return { status: 201, json: { uploadUrl, expirationDateTime: new Date(this.#clock.now().getTime() + 3_600_000).toISOString(), nextExpectedRanges: ['0-'] } };
  }
  /** The address is the permission. Exchange refuses the token of Graph here. */
  #takePiece({ method, url, headers, bytes }: VendorRequest): VendorReply {
    const token = /\/AttachmentSessions\('([^']+)'\)$/.exec(url.pathname)?.[1] ?? '';
    const session = this.#sessions.get(token);
    if (headers.authorization !== undefined || url.searchParams.get('authtoken') !== `secret-${token}`) return graphFailure(401, 'InvalidAuthenticationToken');
    const message = session && this.messages.get(session.messageId);
    if (!session || !message || session.origin !== url.origin || method !== 'PUT') return graphFailure(404, 'ErrorItemNotFound');
    const [, from, to, size] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] ?? '')?.map(Number) ?? [];
    if (from === undefined || to! - from + 1 !== bytes.length || size !== session.size || to! >= size) return graphFailure(400, 'InvalidContentRange');
    if (bytes.length > BODY_MAX_BYTES) return graphFailure(413, 'RequestEntityTooLarge');
    if (from !== session.next) return graphFailure(416, 'InvalidRange');
    session.received.push(bytes);
    session.next = to! + 1;
    if (session.next < size) return { json: { expirationDateTime: new Date(this.#clock.now().getTime() + 3_600_000).toISOString(), nextExpectedRanges: [`${session.next}-`] } };
    this.#sessions.delete(token);
    const { id } = this.#add(message, { name: session.name, contentType: session.contentType, bytes: Buffer.concat(session.received), way: 'session' });
    return { status: 201, headers: { location: `${url.origin}/api/v2.0/Users('me@fixture')/Messages('${encodeURIComponent(message.id)}')/Attachments('${encodeURIComponent(id)}')` }, body: '' };
  }

  #folder(name: string): GraphFolder | undefined {
    return this.folders.get(name) ?? [...this.folders.values()].find((folder) => folder.wellKnown === name.toLowerCase());
  }
  #folderJson(folder: GraphFolder): object {
    return { id: folder.id, displayName: folder.name, parentFolderId: folder.parentId ?? 'root', childFolderCount: [...this.folders.values()].filter((f) => f.parentId === folder.id).length };
  }
  #listFolders(parentId: string | null, url: URL): VendorReply {
    const q = url.searchParams;
    const filter = q.get('$filter');
    const name = filter === null ? null : /^displayName eq '((?:[^']|'')*)'$/i.exec(filter)?.[1]?.replaceAll("''", "'");
    if (name === undefined) return graphFailure(400, 'BadRequest');
    const found = [...this.folders.values()].filter((f) => f.parentId === parentId && (name === null || f.name.toLowerCase() === name.toLowerCase()));
    const [skip, top] = [Number(q.get('$skip') ?? 0), Number(q.get('$top') ?? DEFAULT_PAGE)];
    const next = new URL(url);
    next.searchParams.set('$skip', String(skip + top));
    return { json: { value: found.slice(skip, skip + top).map((f) => this.#folderJson(f)), ...(found.length > skip + top ? { '@odata.nextLink': next.href } : {}) } };
  }

  #delta(folderName: string, q: URLSearchParams, prefer: string | string[] | undefined): VendorReply {
    const folder = this.#folder(folderName);
    if (!folder) return graphFailure(404, 'ErrorItemNotFound');
    if (q.has('$filter')) return graphFailure(400, 'BadRequest');
    const name = q.get('$skiptoken') ?? q.get('$deltatoken');
    let token: DeltaToken;
    if (name === null) {
      const ids = [...this.messages.values()].filter((m) => m.folderId === folder.id).map((m) => m.id);
      token = { kind: 'listing', folderId: folder.id, select: q.get('$select')?.split(',') ?? null, ids, offset: 0, sequence: this.#sequence };
    } else {
      const known = this.#tokens.get(name);
      if (!known || known.folderId !== folder.id) return this.#expired.get(name) === 'syncStateNotFound' ? graphFailure(400, 'syncStateNotFound') : graphFailure(410, 'syncStateNotFound');
      token = known;
    }
    const size = Math.min(Number(/odata\.maxpagesize=(\d+)/.exec([prefer ?? ''].flat().join(','))?.[1] ?? DEFAULT_PAGE), this.deltaPageSize);
    const answer = this.#deltaPage(token, size);
    return { json: this.shapeDelta({ '@odata.context': `${ORIGIN}/v1.0/$metadata#Collection(message)`, ...answer } as typeof answer, folder.id) };
  }
  #deltaPage(token: DeltaToken, size: number): { value: DeltaItem[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string } {
    const next = (kind: '$skiptoken' | '$deltatoken', value: DeltaToken) => {
      const name = `t${++this.#ids}`;
      this.#tokens.set(name, value);
      return this.link(token.folderId, `${kind}=${name}`);
    };
    if (token.kind === 'listing') {
      // The state of this moment: a message that left meanwhile is missing here and shows up in the changes.
      const value = token.ids.slice(token.offset, token.offset + size).map((id) => this.messages.get(id)).filter((m) => m !== undefined && m.folderId === token.folderId).map((m) => select(this.#properties(m!), token.select));
      const offset = token.offset + size;
      return offset < token.ids.length ? { value, '@odata.nextLink': next('$skiptoken', { ...token, offset }) }
        : { value, '@odata.deltaLink': next('$deltatoken', { kind: 'changes', folderId: token.folderId, select: token.select, sequence: token.sequence }) };
    }
    const events = this.#events.filter((e) => e.folderId === token.folderId && e.sequence > token.sequence);
    const page = events.slice(0, size);
    const value = page.map((e) => select(e.item, token.select));
    const following: DeltaToken = { ...token, sequence: page.at(-1)?.sequence ?? token.sequence };
    return events.length > size ? { value, '@odata.nextLink': next('$skiptoken', following) } : { value, '@odata.deltaLink': next('$deltatoken', following) };
  }
}

const flagOf = (message: GraphMessage) => ({ flagStatus: message.flagged ? 'flagged' : 'notFlagged' });
/** `id` and annotations are always part of an answer. */
function select(item: DeltaItem, fields: string[] | null): DeltaItem {
  if (!fields) return item;
  return Object.fromEntries(Object.entries(item).filter(([name]) => name === 'id' || name.startsWith('@') || fields.includes(name))) as DeltaItem;
}
export function graphFailure(status: number, code: string, headers: Record<string, string> = {}): VendorReply {
  return { status, headers, json: { error: { code, message: 'fixture error' } } };
}
