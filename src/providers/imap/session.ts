import { MailtrixError } from '../../domain/errors.ts';
import type { MailSession } from '../../domain/ports.ts';
import type { MailboxSnapshot, MessageMeta } from '../../domain/types.ts';
import { toSafeError } from './errors.ts';
import type { FetchMessageObject, ImapFlow } from './provider.ts';
import { compressUids } from './uid-set.ts';

const LOGOUT_TIMEOUT_MS = 5_000;
const METADATA_CHUNK = 500;
/** Bound on the searches one limited range may be split into. */
const MAX_SPLIT_SEARCHES = 500;

/**
 * The read-only view of one connection. Only `EXAMINE`, `UID SEARCH`, `UID FETCH` with `BODY.PEEK` and
 * `LOGOUT` are reachable from here (invariant I-1).
 */
export class ImapSession implements MailSession {
  readonly #client: ImapFlow;
  readonly #connectionError: () => unknown;
  #limited = false;

  constructor(client: ImapFlow, connectionError: () => unknown) {
    this.#client = client;
    this.#connectionError = connectionError;
    // RFC 9738: the server handled only a part of the messages, whether it says OK or NO. The library
    // reports the code as the server wrote it, and its case has no meaning.
    client.on('response', ({ code }) => { this.#limited = /^(MESSAGELIMIT|LIMIT)$/i.test(code ?? ''); });
  }

  async openMailbox(path: string): Promise<MailboxSnapshot> {
    const box = await this.#call(() => this.#client.mailboxOpen(path, { readOnly: true }));
    if (!box.uidValidity) throw new MailtrixError('protocol_error', 'the server did not report UIDVALIDITY');
    const exists = Number(box.exists ?? 0);
    const uidNext = box.uidNext ? Number(box.uidNext) : (await this.#highestUid(exists)) + 1;
    return { uidValidity: String(box.uidValidity), uidNext, exists };
  }

  async searchUids({ fromUid, toUid, since }: { fromUid: number; toUid?: number; since?: Date }): Promise<number[]> {
    if (toUid !== undefined && toUid < fromUid) return [];
    const found = new Set<number>();
    const pending: [number, number | null][] = [[fromUid, toUid ?? null]];
    for (let searches = 0; pending.length > 0; searches += 1) {
      const [from, to] = pending.pop()!;
      const uids = await this.#search(from, to, since);
      if (uids) {
        // `n:*` always matches the last message, even when its UID is lower than n.
        for (const uid of uids) if (uid >= from && (to === null || uid <= to)) found.add(uid);
        continue;
      }
      const end = to ?? (await this.#highestUid(1));
      if (end < from) continue;
      if (end === from || searches >= MAX_SPLIT_SEARCHES) throw new MailtrixError('protocol_error', 'the server limits searches too much to list the mailbox');
      const middle = Math.floor((from + end) / 2);
      // The open end stays open, so a message that arrives during the split is not lost.
      pending.push([middle + 1, to], [from, middle]);
    }
    return [...found].sort((a, b) => a - b);
  }

  async fetchMetadata(uids: number[]): Promise<Map<number, MessageMeta>> {
    const wanted = new Set(uids);
    const partial = new Map<number, Partial<MessageMeta>>();
    for (let i = 0; i < uids.length; i += METADATA_CHUNK) {
      const range = compressUids(uids.slice(i, i + METADATA_CHUNK));
      await this.#call(async () => {
        for await (const row of this.#client.fetch(range, { uid: true, flags: true, internalDate: true, size: true }, { uid: true })) {
          if (wanted.has(row.uid)) partial.set(row.uid, { ...partial.get(row.uid), ...readRow(row) });
        }
      });
    }
    const complete = new Map<number, MessageMeta>();
    for (const [uid, row] of partial) {
      const { size, receivedAt, seen, flagged } = row;
      if (size !== undefined && receivedAt !== undefined && seen !== undefined && flagged !== undefined) complete.set(uid, { uid, size, receivedAt, seen, flagged });
    }
    return complete;
  }

  async fetchSource(uid: number, maxBytes: number): Promise<Uint8Array | null> {
    const row = await this.#call(() => this.#client.fetchOne(String(uid), { uid: true, source: { start: 0, maxLength: maxBytes } }, { uid: true }));
    if (!row || row.uid !== uid || !row.source) return null;
    if (row.source.length > maxBytes) throw new MailtrixError('protocol_error', 'the server sent more of the message than requested');
    return row.source;
  }

  async close(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, LOGOUT_TIMEOUT_MS); });
    try {
      // The outcome does not matter: the socket is dropped either way.
      await Promise.race([this.#client.logout().catch(() => {}), expired]);
    } finally {
      clearTimeout(timer);
      this.destroy();
    }
  }

  destroy(): void { this.#client.close(); }

  /** Null when the server applied a message limit, so the answer may be incomplete. */
  async #search(from: number, to: number | null, since?: Date): Promise<number[] | null> {
    this.#limited = false;
    // SINCE compares only the date, in the server's time zone. One day earlier is always enough.
    const window = since ? { since: new Date(since.getTime() - 86_400_000) } : {};
    let result: unknown;
    try {
      result = await this.#client.search({ uid: `${from}:${to ?? '*'}`, ...window }, { uid: true, strict: true });
    } catch (error) {
      if (!this.#limited) throw toSafeError(error, this.#connectionError());
    }
    if (this.#limited) return null;
    if (!Array.isArray(result)) throw new MailtrixError('protocol_error', 'the server refused the search');
    return result as number[];
  }

  async #highestUid(exists: number): Promise<number> {
    if (exists === 0) return 0;
    const result = await this.#call(() => this.#client.search({ uid: '*' }, { uid: true, strict: true }));
    if (!Array.isArray(result)) throw new MailtrixError('protocol_error', 'the server refused the search');
    return Math.max(0, ...(result as number[]).slice(-10));
  }

  async #call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      throw toSafeError(error, this.#connectionError());
    }
  }
}

/** A server may split the items of one message over several rows. Each row reports what it has. */
function readRow(row: FetchMessageObject): Partial<MessageMeta> {
  const receivedAt = row.internalDate === undefined ? undefined : new Date(row.internalDate);
  // The case of a flag has no meaning.
  const flags = row.flags && new Set([...row.flags].map((flag) => flag.toLowerCase()));
  return {
    ...(typeof row.size === 'number' ? { size: row.size } : {}),
    ...(receivedAt && !Number.isNaN(receivedAt.getTime()) ? { receivedAt } : {}),
    ...(flags ? { seen: flags.has('\\seen'), flagged: flags.has('\\flagged') } : {}),
  };
}
