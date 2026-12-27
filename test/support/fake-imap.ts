/**
 * Scripted IMAP4rev1 server over real sockets. It advertises only the extensions of `extensions`, logs every command and
 * lets a test inject faults per command. Mailbox contents are plain objects a test edits directly.
 */
import net from 'node:net';
import tls from 'node:tls';
import { compressUids } from '../../src/providers/imap/uid-set.ts';

export interface FakeMessage { uid: number; source: Buffer; internalDate: Date; flags: Set<string> }

export class FakeMailbox {
  uidValidity: number;
  uidNext = 1;
  messages: FakeMessage[] = [];
  /** Shown by `LIST`, for example `\Junk`. */
  specialUse: string | null = null;
  /** False: the mailbox permits no new keywords. */
  keywords = true;
  constructor(uidValidity = 1000) { this.uidValidity = uidValidity; }
  append(source: string | Buffer, options: { internalDate?: Date; seen?: boolean; uid?: number } = {}): FakeMessage {
    const uid = options.uid ?? this.uidNext;
    const message: FakeMessage = {
      uid, source: Buffer.from(source), internalDate: options.internalDate ?? new Date(),
      flags: new Set(options.seen ? ['\\Seen'] : []),
    };
    this.messages.push(message);
    this.messages.sort((a, b) => a.uid - b.uid);
    this.uidNext = Math.max(this.uidNext, uid + 1);
    return message;
  }
  remove(uid: number): FakeMessage | undefined {
    const index = this.messages.findIndex((m) => m.uid === uid);
    return index < 0 ? undefined : this.messages.splice(index, 1)[0];
  }
  moveTo(uid: number, target: FakeMailbox): FakeMessage {
    const message = this.remove(uid);
    if (!message) throw new Error(`no message ${uid}`);
    const moved = target.append(message.source, { internalDate: message.internalDate });
    moved.flags = new Set(message.flags);
    return moved;
  }
  /** Same messages under a new UIDVALIDITY, renumbered from 1. */
  resetUids(uidValidity: number): void {
    this.uidValidity = uidValidity;
    this.messages.forEach((m, i) => { m.uid = i + 1; });
    this.uidNext = this.messages.length + 1;
  }
}

export interface FakeCommand {
  /** Upper case; UID commands as `UID FETCH`. */
  name: string;
  args: string;
  /** The line as received, without the tag. May contain credentials. */
  line: string;
  connection: number;
  mailbox: string | null;
  tls: boolean;
}

export type Fault =
  | { kind: 'hang' }
  | { kind: 'drop' }
  /** Waits, then answers normally. */
  | { kind: 'wait'; until: Promise<unknown> }
  /** Tagged answer without the normal result, e.g. `NO [UNAVAILABLE] later`. */
  | { kind: 'reply'; tagged: string; untagged?: string[]; /** The command takes effect all the same. */ effect?: boolean }
  /** Sends these untagged lines, or none, and no tagged answer. With `effect` the command takes effect before. */
  | { kind: 'broken'; untagged?: string[]; effect: boolean; then: 'close' | 'hang' }
  /** Normal answer with these UIDs left out, and an optional response code in the tagged OK. */
  | { kind: 'omit'; uids: number[]; code?: string }
  /** Sends only this many bytes of the answer, then closes the connection. */
  | { kind: 'cut'; bytes: number }
  /** Sends the whole message although a partial range was requested. */
  | { kind: 'ignore-partial' };

export interface FakeImapOptions {
  security: 'tls' | 'starttls';
  key: string | Buffer;
  cert: string | Buffer;
  user?: string;
  password?: string;
  /** With `starttls`: do not advertise or accept STARTTLS. */
  hideStarttls?: boolean;
  /** Default: none. */
  extensions?: ('MOVE' | 'UIDPLUS' | 'SPECIAL-USE' | 'ESEARCH')[];
}

export class FakeImapServer {
  readonly mailboxes = new Map<string, FakeMailbox>([['INBOX', new FakeMailbox()]]);
  readonly commands: FakeCommand[] = [];
  /** Return a fault to change the answer to one command, or undefined for normal behavior. */
  fault: (command: FakeCommand) => Fault | undefined = () => undefined;
  /** Accept connections but never send a greeting. */
  silent = false;
  user: string;
  password: string;
  /** A test may change them; they count from the next answer on. */
  readonly extensions: Set<string>;
  /** Announced as `APPENDLIMIT` and enforced. Null: neither. */
  appendLimit: number | null = null;
  port = 0;
  connections = 0;
  readonly host = '127.0.0.1';
  readonly #options: FakeImapOptions;
  readonly #server: net.Server;
  readonly #sockets = new Set<net.Socket>();

  private constructor(options: FakeImapOptions) {
    this.#options = options;
    this.user = options.user ?? 'user@example.test';
    this.password = options.password ?? 'correct horse';
    this.extensions = new Set(options.extensions);
    // TLS handshakes can finish in any order, so the number is fixed when the raw connection arrives.
    const numbers = new Map<number | undefined, number>();
    const onSocket = (socket: net.Socket) => this.#serve(socket, options.security === 'tls', numbers.get(socket.remotePort)!);
    this.#server = options.security === 'tls'
      ? tls.createServer({ key: options.key, cert: options.cert }, onSocket)
      : net.createServer(onSocket);
    this.#server.on('connection', (raw: net.Socket) => {
      this.connections += 1;
      numbers.set(raw.remotePort, this.connections);
      this.#sockets.add(raw);
      raw.on('error', () => {});
      raw.on('close', () => this.#sockets.delete(raw));
    });
    this.#server.on('tlsClientError', () => {});
  }

  static async start(options: FakeImapOptions): Promise<FakeImapServer> {
    const server = new FakeImapServer(options);
    await new Promise<void>((resolve) => server.#server.listen(0, server.host, resolve));
    server.port = (server.#server.address() as net.AddressInfo).port;
    return server;
  }

  get inbox(): FakeMailbox { return this.mailbox('INBOX'); }
  mailbox(path: string): FakeMailbox {
    let box = this.mailboxes.get(path);
    if (!box) { box = new FakeMailbox(); this.mailboxes.set(path, box); }
    return box;
  }
  count(name: string): number { return this.commands.filter((c) => c.name === name).length; }
  get openConnections(): number { return this.#sockets.size; }
  dropAll(): void { for (const s of this.#sockets) s.destroy(); }
  async stop(): Promise<void> {
    this.dropAll();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #serve(initial: net.Socket, secure: boolean, connection: number): void {
    let socket = initial;
    let isTls = secure;
    let authenticated = false;
    let selected: string | null = null;
    let writable = false;
    let buffer = Buffer.alloc(0);
    // The chunks of a large literal are joined only when all of it has come.
    let waiting: Buffer[] = [];
    let missing = 0;
    let queue = Promise.resolve();
    const startTls = this.#options.security === 'starttls' && !this.#options.hideStarttls;
    const capabilities = () => `IMAP4rev1${startTls && !isTls ? ' STARTTLS LOGINDISABLED' : ''}${[...this.extensions].map((name) => ` ${name}`).join('')}${this.appendLimit === null ? '' : ` APPENDLIMIT=${this.appendLimit}`}`;
    const send = (data: string | Buffer) => { if (!socket.destroyed) socket.write(data); };

    const onData = (chunk: Buffer) => {
      waiting.push(chunk);
      missing -= chunk.length;
      if (missing > 0) return;
      buffer = Buffer.concat([buffer, ...waiting]);
      waiting = [];
      missing = 0;
      for (;;) {
        const end = nextCommandEnd(buffer, send);
        if (end <= 0) { missing = -end; break; }
        const bytes = buffer.subarray(0, end);
        const raw = bytes.toString('utf8').replace(/\r\n$/, '');
        buffer = buffer.subarray(end);
        queue = queue.then(() => handle(raw, bytes)).catch(() => { socket.destroy(); });
      }
    };
    const attach = (s: net.Socket) => { s.on('data', onData); s.on('error', () => {}); };

    const handle = async (raw: string, bytes: Buffer): Promise<void> => {
      const space = raw.indexOf(' ');
      const tag = raw.slice(0, space);
      const line = raw.slice(space + 1);
      const parts = /^(UID \w+|\w+)\s*([\s\S]*)$/i.exec(line);
      const name = (parts?.[1] ?? line).toUpperCase();
      const args = parts?.[2] ?? '';
      const command: FakeCommand = { name, args, line, connection, mailbox: selected, tls: isTls };
      this.commands.push(command);
      const fault = this.fault(command);
      if (fault?.kind === 'hang') return new Promise(() => {});
      if (fault?.kind === 'drop') { socket.destroy(); return; }
      if (fault?.kind === 'wait') await fault.until;
      if (fault?.kind === 'reply' && !fault.effect) {
        send([...(fault.untagged ?? []).map((u) => `* ${u}\r\n`), `${tag} ${fault.tagged}\r\n`].join(''));
        return;
      }
      const out: Buffer[] = [];
      const untagged = (text: string) => out.push(Buffer.from(`* ${text}\r\n`));
      const finish = (text: string) => {
        if (fault?.kind === 'reply') { send([...(fault.untagged ?? []).map((u) => `* ${u}\r\n`), `${tag} ${fault.tagged}\r\n`].join('')); return; }
        if (fault?.kind === 'broken') { socket.write((fault.untagged ?? []).map((u) => `* ${u}\r\n`).join(''), () => { if (fault.then === 'close') socket.destroy(); }); return; }
        out.push(Buffer.from(`${tag} ${text}\r\n`));
        const all = Buffer.concat(out);
        if (fault?.kind === 'cut') { socket.write(all.subarray(0, fault.bytes), () => socket.destroy()); return; }
        send(all);
      };
      if (fault?.kind === 'broken' && !fault.effect) { finish(''); return; }
      const okCode = fault?.kind === 'omit' && fault.code ? `[${fault.code}] ` : '';
      const omitted = new Set(fault?.kind === 'omit' ? fault.uids : []);
      const box = selected === null ? undefined : this.mailboxes.get(selected);

      switch (name) {
        case 'CAPABILITY': untagged(`CAPABILITY ${capabilities()}`); return finish('OK done');
        case 'NOOP': return finish('OK done');
        case 'ID': untagged('ID NIL'); return finish('OK done');
        case 'LOGOUT': untagged('BYE bye'); finish('OK done'); socket.end(); return;
        case 'STARTTLS': {
          if (!startTls || isTls) return finish('BAD not available');
          finish('OK begin');
          socket.removeListener('data', onData);
          buffer = Buffer.alloc(0);
          const secured = new tls.TLSSocket(socket, { isServer: true, key: this.#options.key, cert: this.#options.cert });
          socket = secured;
          isTls = true;
          attach(secured);
          return;
        }
        case 'LOGIN': {
          if (!isTls) return finish('NO [PRIVACYREQUIRED] use TLS');
          const [user, password] = readStrings(args);
          if (user !== this.user || password !== this.password) return finish('NO [AUTHENTICATIONFAILED] rejected');
          authenticated = true;
          return finish('OK logged in');
        }
      }
      if (!authenticated) return finish('BAD log in first');
      switch (name) {
        case 'NAMESPACE': untagged('NAMESPACE (("" "/")) NIL NIL'); return finish('OK done');
        case 'LIST':
        case 'LSUB': {
          const pattern = readStrings(args.replace(/^\([^)]*\)\s*/, ''))[1] ?? '';
          if (pattern === '') untagged(`${name} (\\Noselect) "/" ""`);
          else {
            const regex = new RegExp(`^${pattern.split('').map((c) => (c === '*' ? '.*' : c === '%' ? '[^/]*' : c.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`, 'i');
            for (const [path, { specialUse }] of this.mailboxes) if (regex.test(path)) untagged(`${name} (${specialUse ?? ''}) "/" "${path}"`);
          }
          return finish('OK done');
        }
        case 'EXAMINE':
        case 'SELECT': {
          const path = readStrings(args)[0] ?? '';
          const key = path.toUpperCase() === 'INBOX' ? 'INBOX' : path;
          const target = this.mailboxes.get(key);
          if (!target) { selected = null; return finish('NO [NONEXISTENT] no such mailbox'); }
          selected = key;
          untagged('FLAGS (\\Seen \\Flagged \\Deleted \\Answered \\Draft)');
          untagged(`${target.messages.length} EXISTS`);
          untagged('0 RECENT');
          untagged(`OK [UIDVALIDITY ${target.uidValidity}] ok`);
          untagged(`OK [UIDNEXT ${target.uidNext}] ok`);
          if (name === 'SELECT') untagged(`OK [PERMANENTFLAGS (\\Seen \\Flagged \\Deleted \\Answered \\Draft${target.keywords ? ' \\*' : ''})] ok`);
          writable = name === 'SELECT';
          return finish(`OK [${name === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] done`);
        }
        case 'UID SEARCH': {
          if (!box) return finish('BAD no mailbox');
          const ret = /^RETURN\s*\(([^)]*)\)\s*([\s\S]*)$/i.exec(args);
          if (ret && !this.extensions.has('ESEARCH')) return finish('BAD ESEARCH not supported');
          const match = compileSearch(ret ? ret[2]! : args, box);
          if (!match) return finish('BAD unsupported search');
          const uids = box.messages.filter((m) => match(m) && !omitted.has(m.uid)).map((m) => m.uid);
          if (ret) {
            const opts = ret[1]!.toUpperCase().split(/\s+/).filter(Boolean);
            const parts: string[] = [];
            if (opts.includes('ALL') && uids.length > 0) parts.push(`ALL ${compressUids(uids)}`);
            if (opts.includes('COUNT')) parts.push(`COUNT ${uids.length}`);
            untagged(`ESEARCH (TAG "${tag}") UID${parts.length ? ` ${parts.join(' ')}` : ''}`);
          } else {
            untagged(`SEARCH${uids.map((u) => ` ${u}`).join('')}`);
          }
          return finish(`OK ${okCode}done`);
        }
        case 'UID FETCH': {
          if (!box) return finish('BAD no mailbox');
          const m = /^(\S+)\s+\(?([\s\S]*?)\)?$/.exec(args);
          const inSet = m && compileSet(m[1]!, box);
          if (!m || !inSet) return finish('BAD bad fetch');
          const items = m[2]!.match(/BODY(?:\.PEEK)?\[[^\]]*\](?:<[\d.]+>)?|[A-Z0-9.]+/gi) ?? [];
          for (const [index, message] of box.messages.entries()) {
            if (!inSet(message.uid) || omitted.has(message.uid)) continue;
            const row: Buffer[] = [Buffer.from(`* ${index + 1} FETCH (UID ${message.uid}`)];
            for (const item of items) {
              const upper = item.toUpperCase();
              if (upper === 'UID') continue;
              else if (upper === 'FLAGS') row.push(Buffer.from(` FLAGS (${[...message.flags].join(' ')})`));
              else if (upper === 'INTERNALDATE') row.push(Buffer.from(` INTERNALDATE "${imapDate(message.internalDate)}"`));
              else if (upper === 'RFC822.SIZE') row.push(Buffer.from(` RFC822.SIZE ${message.source.length}`));
              else {
                const body = /^BODY(\.PEEK)?\[\](?:<(\d+)\.(\d+)>)?$/.exec(upper);
                if (!body) return finish(`BAD unsupported item ${item}`);
                if (!body[1]) message.flags.add('\\Seen');
                const partial = body[2] !== undefined;
                const start = partial ? Number(body[2]) : 0;
                const data = partial && fault?.kind !== 'ignore-partial'
                  ? message.source.subarray(start, start + Number(body[3])) : message.source;
                row.push(Buffer.from(` BODY[]${partial ? `<${start}>` : ''} {${data.length}}\r\n`), data);
              }
            }
            row.push(Buffer.from(')\r\n'));
            out.push(...row);
          }
          return finish(`OK ${okCode}done`);
        }
        case 'UID MOVE':
        case 'UID COPY': {
          const parts = /^(\S+)\s+([\s\S]+)$/.exec(args);
          const inSet = parts && box && compileSet(parts[1]!, box);
          if (!box || !inSet || !writable || (name === 'UID MOVE' && !this.extensions.has('MOVE'))) return finish('BAD not possible');
          const path = readStrings(parts[2]!)[0] ?? '';
          const target = this.mailboxes.get(path.toUpperCase() === 'INBOX' ? 'INBOX' : path);
          if (!target) return finish('NO [TRYCREATE] no such mailbox');
          const found = box.messages.filter((m) => inSet(m.uid));
          const copies = found.map((m) => {
            const copy = target.append(m.source, { internalDate: m.internalDate });
            copy.flags = new Set(m.flags);
            return copy;
          });
          const code = found.length > 0 && this.extensions.has('UIDPLUS')
            ? `[COPYUID ${target.uidValidity} ${found.map((m) => m.uid).join(',')} ${copies.map((m) => m.uid).join(',')}] ` : '';
          if (name === 'UID COPY') return finish(`OK ${code}done`);
          if (code) untagged(`OK ${code}moved`);
          for (const m of found) { untagged(`${box.messages.indexOf(m) + 1} EXPUNGE`); box.remove(m.uid); }
          return finish('OK done');
        }
        case 'UID STORE': {
          const parts = /^(\S+)\s+([+-]?)FLAGS(\.SILENT)?\s+\(?([^()]*)\)?$/i.exec(args);
          const inSet = parts && box && compileSet(parts[1]!, box);
          if (!box || !inSet || !writable) return finish('BAD not possible');
          const flags = parts[4]!.split(' ').filter(Boolean);
          if (!box.keywords && flags.some((flag) => !flag.startsWith('\\'))) return finish('NO keywords are not permitted');
          for (const [index, m] of box.messages.entries()) {
            if (!inSet(m.uid)) continue;
            if (parts[2] === '') m.flags.clear();
            for (const flag of flags) if (parts[2] === '-') m.flags.delete(flag); else m.flags.add(flag);
            if (!parts[3]) untagged(`${index + 1} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(' ')}))`);
          }
          return finish('OK done');
        }
        // The plain form and CLOSE erase everything that is marked, as a real server does.
        case 'UID EXPUNGE':
        case 'EXPUNGE':
        case 'CLOSE': {
          const inSet = name === 'UID EXPUNGE' ? box && this.extensions.has('UIDPLUS') && compileSet(args.trim(), box) : () => true;
          if (!box || !inSet || (!writable && name !== 'CLOSE')) return finish('BAD not possible');
          if (writable) for (const m of box.messages.filter((x) => x.flags.has('\\Deleted') && inSet(x.uid))) {
            if (name !== 'CLOSE') untagged(`${box.messages.indexOf(m) + 1} EXPUNGE`);
            box.remove(m.uid);
          }
          if (name === 'CLOSE') selected = null;
          return finish('OK done');
        }
        case 'APPEND': {
          const head = /^([\s\S]*?)\{(\d+)\+?\}\r\n/.exec(bytes.subarray(space + 1).toString('latin1'));
          if (!head) return finish('BAD no message');
          const path = readStrings(head[1]!.slice('APPEND '.length))[0] ?? '';
          const target = this.mailboxes.get(path.toUpperCase() === 'INBOX' ? 'INBOX' : path);
          if (!target) return finish('NO [TRYCREATE] no such mailbox');
          if (this.appendLimit !== null && Number(head[2]) > this.appendLimit) return finish('NO [TOOBIG] the message is too large');
          const start = space + 1 + head[0].length;
          const message = target.append(Buffer.from(bytes.subarray(start, start + Number(head[2]))));
          for (const flag of /\(([^()]*)\)/.exec(head[1]!)?.[1]?.split(' ').filter(Boolean) ?? []) message.flags.add(flag);
          return finish(`OK ${this.extensions.has('UIDPLUS') ? `[APPENDUID ${target.uidValidity} ${message.uid}] ` : ''}done`);
        }
      }
      return finish('BAD unknown command');
    };

    attach(socket);
    if (!this.silent) send(`* OK [CAPABILITY ${capabilities()}] ready\r\n`);
  }
}

/** End offset of the first complete command. When more data is needed 0, or the number of bytes that a literal misses as a negative number. */
function nextCommandEnd(buffer: Buffer, send: (s: string) => void): number {
  let from = 0;
  for (;;) {
    const eol = buffer.indexOf('\r\n', from);
    if (eol < 0) return 0;
    const literal = /\{(\d+)(\+?)\}$/.exec(buffer.subarray(from, eol).toString('latin1'));
    if (!literal) return eol + 2;
    from = eol + 2 + Number(literal[1]);
    if (buffer.length < from) { if (!literal[2] && buffer.length === eol + 2) send('+ go\r\n'); return buffer.length - from; }
  }
}

function readStrings(args: string): string[] {
  const out: string[] = [];
  const regex = /"((?:[^"\\]|\\.)*)"|\{(\d+)\+?\}\r\n|([^\s"]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(args))) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\(.)/g, '$1'));
    else if (m[2] !== undefined) {
      const bytes = Buffer.from(args.slice(regex.lastIndex)).subarray(0, Number(m[2])).toString();
      out.push(bytes);
      regex.lastIndex += bytes.length;
    } else out.push(m[3]!);
  }
  return out;
}

function compileSet(set: string, box: FakeMailbox): ((uid: number) => boolean) | null {
  if (!/^[\d:*,]+$/.test(set)) return null;
  const highest = box.messages.at(-1)?.uid ?? 0;
  const value = (s: string) => (s === '*' ? highest : Number(s));
  const ranges = set.split(',').map((part) => {
    const [a, b] = part.split(':');
    const x = value(a!);
    const y = b === undefined ? x : value(b);
    return [Math.min(x, y), Math.max(x, y)] as const;
  });
  return (uid) => ranges.some(([lo, hi]) => uid >= lo && uid <= hi);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function compileSearch(args: string, box: FakeMailbox): ((m: FakeMessage) => boolean) | null {
  const tokens = args.trim().split(/\s+/);
  const tests: ((m: FakeMessage) => boolean)[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!.toUpperCase();
    if (token === 'ALL') continue;
    if (token === 'CHARSET') { i += 1; continue; }
    if (token === 'UID') {
      const inSet = compileSet(tokens[++i] ?? '', box);
      if (!inSet) return null;
      tests.push((m) => inSet(m.uid));
    } else if (token === 'SINCE' || token === 'BEFORE') {
      const d = /^"?(\d{1,2})-(\w{3})-(\d{4})"?$/.exec(tokens[++i] ?? '');
      if (!d) return null;
      const at = Date.UTC(Number(d[3]), MONTHS.findIndex((x) => x.toLowerCase() === d[2]!.toLowerCase()), Number(d[1]));
      tests.push((m) => {
        const day = Math.floor(m.internalDate.getTime() / 86_400_000) * 86_400_000;
        return token === 'SINCE' ? day >= at : day < at;
      });
    } else if (/^[\d:*,]+$/.test(token)) {
      // Sequence numbers.
      const numbers = compileSet(token.replaceAll('*', String(box.messages.length)), box)!;
      tests.push((m) => numbers(box.messages.indexOf(m) + 1));
    } else return null;
  }
  return (m) => tests.every((t) => t(m));
}

function imapDate(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(date.getUTCDate())}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())} +0000`;
}
