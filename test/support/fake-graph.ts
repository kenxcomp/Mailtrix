import type { Clock } from '../../src/domain/ports.ts';
import type { FakeOAuth } from './fake-oauth.ts';
import type { VendorHost, VendorNet, VendorReply, VendorRequest } from './vendor-net.ts';

export interface GraphFolder { id: string; name: string; parentId: string | null; wellKnown: string | null }
export interface GraphMessage {
  id: string; conversationId: string; folderId: string; receivedAt: number; isRead: boolean; flagged: boolean; isDraft: boolean; raw: Buffer; categories: string[];
  /** Grows with every change and is part of the ETag. */
  version: number;
}
type DeltaItem = Record<string, unknown> & { id: string };
interface DeltaEvent { sequence: number; folderId: string; item: DeltaItem }
type DeltaToken = { folderId: string; select: string[] | null } & ({ kind: 'listing'; ids: string[]; offset: number; sequence: number } | { kind: 'changes'; sequence: number });

const ORIGIN = 'https://graph.microsoft.com';
const DEFAULT_PAGE = 10;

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
  readonly inbox: GraphFolder;
  readonly #oauth: FakeOAuth;
  readonly #clock: Clock;
  readonly #tokens = new Map<string, DeltaToken>();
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
      categories: options.categories ?? [], version: 0,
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

  #handle(request: VendorRequest): VendorReply {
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
    const message = /^messages\/([^/]+)(\/\$value)?$/i.exec(path);
    const found = message ? this.messages.get(decodeURIComponent(message[1]!)) : undefined;
    if (!found) return graphFailure(404, 'ErrorItemNotFound');
    if (message![2]) return { headers: { 'content-type': 'text/plain' }, body: found.raw };
    return { json: select(this.#properties(found), q.get('$select')?.split(',') ?? null) };
  }

  #write({ method, url, headers, body }: VendorRequest): VendorReply {
    const path = /^\/v1\.0\/me\/(.+)$/.exec(url.pathname)?.[1] ?? '';
    const [, id, verb] = /^messages\/([^/]+)(?:\/(move|permanentDelete))?$/.exec(path) ?? [];
    const known = method === 'PATCH' ? id !== undefined && verb === undefined : method === 'POST' && (path === 'sendMail' || path === 'messages' || verb !== undefined);
    if (!known) return graphFailure(404, 'ResourceNotFound');
    if (!this.#oauth.allows(headers.authorization, path === 'sendMail' ? 'Mail.Send' : 'Mail.ReadWrite')) return graphFailure(403, 'ErrorAccessDenied');
    if (id === undefined) {
      if (!/^text\/plain\b/.test(headers['content-type'] ?? '') || !/^[A-Za-z0-9+/\s]+=*\s*$/.test(body)) return graphFailure(400, 'ErrorMimeContentInvalidBase64String');
      const draft = path === 'messages';
      const folder = draft ? this.wellKnown('drafts', 'Drafts') : this.wellKnown('sentitems', 'Sent Items');
      const message = this.deliver(Buffer.from(body, 'base64'), { folderId: folder.id, isDraft: draft, isRead: true });
      (draft ? this.drafts : this.sent).push(message);
      return draft ? { status: 201, json: this.#properties(message) } : { status: 202, body: '' };
    }
    const message = this.messages.get(decodeURIComponent(id));
    if (!message) return graphFailure(404, 'ErrorItemNotFound');
    if (verb === 'permanentDelete') { this.remove(message.id); return { status: 204, body: '' }; }
    let input: any;
    try { input = JSON.parse(body); } catch { return graphFailure(400, 'BadRequest'); }
    if (!/^application\/json\b/.test(headers['content-type'] ?? '')) return graphFailure(415, 'UnsupportedMediaType');
    if (verb === 'move') {
      const folder = this.#folder(String(input.destinationId));
      return folder ? { status: 201, json: this.#properties(this.move(message.id, folder.id)) } : graphFailure(404, 'ErrorItemNotFound');
    }
    if (headers['if-match'] !== undefined && headers['if-match'] !== this.#properties(message)['@odata.etag']) return graphFailure(412, 'ErrorIrresolvableConflict');
    if (!Array.isArray(input.categories) || Object.keys(input).length !== 1) return graphFailure(400, 'BadRequest');
    this.update(message.id, { categories: input.categories });
    return { json: this.#properties(message) };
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
