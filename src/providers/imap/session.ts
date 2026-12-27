import { MailtrixError } from '../../domain/errors.ts';
import type { MailSession } from '../../domain/ports.ts';
import type { MailboxSnapshot, MessageMeta } from '../../domain/types.ts';
import { closeConnection, type FetchMessageObject, type ImapFlow } from './client.ts';
import { toSafeError } from './errors.ts';
import { compressUids, expandUidSet } from './uid-set.ts';

const METADATA_CHUNK = 500;
/** Bound on the searches one limited range may be split into. */
const MAX_SPLIT_SEARCHES = 500;
/** Upper bound on UIDs accepted from one ESEARCH ALL response (matches imapflow's ceiling). */
const MAX_ESEARCH_UIDS = 0x100_0000;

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

  async fetchSource(uid: number, maxBytes: number, offset = 0): Promise<Uint8Array | null> {
    const row = await this.#call(() => this.#client.fetchOne(String(uid), { uid: true, source: { start: offset, maxLength: maxBytes } }, { uid: true }));
    if (!row || row.uid !== uid || !row.source) return null;
    if (row.source.length > maxBytes) throw new MailtrixError('protocol_error', 'the server sent more of the message than requested');
    return row.source;
  }

  close(): Promise<void> { return closeConnection(this.#client); }

  destroy(): void { this.#client.close(); }

  /** Null when the server applied a message limit, so the answer may be incomplete. */
  async #search(from: number, to: number | null, since?: Date): Promise<number[] | null> {
    this.#limited = false;
    // SINCE compares only the date, in the server's time zone. One day earlier is always enough.
    const window = since ? { since: new Date(since.getTime() - 86_400_000) } : {};
    const useEsearch = this.#client.capabilities.has('ESEARCH');
    let result: unknown;
    try {
      result = await this.#rawSearch({ uid: `${from}:${to ?? '*'}`, ...window }, useEsearch);
    } catch (error) {
      if (!this.#limited) throw toSafeError(error, this.#connectionError());
    }
    if (this.#limited) return null;
    return readSearchResult(result, useEsearch);
  }

  async #highestUid(exists: number): Promise<number> {
    if (exists === 0) return 0;
    const useEsearch = this.#client.capabilities.has('ESEARCH');
    const result = await this.#call(() => this.#rawSearch({ uid: '*' }, useEsearch));
    const uids = readSearchResult(result, useEsearch);
    return Math.max(0, ...uids.slice(-10));
  }

  /**
   * Uses RFC 4731 ESEARCH `RETURN (ALL COUNT)` when advertised. Some servers (notably Apple iCloud)
   * omit the untagged `* SEARCH` line for empty plain searches, which violates `strict` plain SEARCH;
   * ESEARCH returns an explicit `COUNT 0`, so silent `OK` responses without any answer still fail.
   */
  #rawSearch(criteria: Record<string, unknown>, useEsearch: boolean): Promise<unknown> {
    return useEsearch
      ? this.#client.search(criteria, { uid: true, returnOptions: ['ALL', 'COUNT'] })
      : this.#client.search(criteria, { uid: true, strict: true });
  }

  async #call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      throw toSafeError(error, this.#connectionError());
    }
  }
}

function readSearchResult(result: unknown, useEsearch: boolean): number[] {
  if (!useEsearch) {
    if (!Array.isArray(result)) throw new MailtrixError('protocol_error', 'the server refused the search');
    return result as number[];
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new MailtrixError('protocol_error', 'the server refused the search');
  }
  const { all, count } = result as { all?: unknown; count?: unknown };
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > MAX_ESEARCH_UIDS) {
    throw new MailtrixError('protocol_error', 'the server refused the search');
  }
  if (count === 0) {
    if (all !== undefined) throw new MailtrixError('protocol_error', 'the server returned an inconsistent search');
    return [];
  }
  if (typeof all !== 'string') throw new MailtrixError('protocol_error', 'the server returned an incomplete search');
  const uids = expandUidSet(all, count);
  if (!uids || uids.length !== count) throw new MailtrixError('protocol_error', 'the server returned an incomplete search');
  return uids;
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
