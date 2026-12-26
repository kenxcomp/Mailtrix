import { GMAIL_API } from '../../domain/contracts/oauth.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { FeedSession } from '../../domain/ports.ts';
import type { FeedItem, FeedState } from '../../domain/types.ts';
import { ApiRefusal, createApiClient, serverTime, type ApiDeps } from '../api-client.ts';
import { decodeCursor, encodeCursor, type GmailCursor } from './cursor.ts';
import { GMAIL } from './errors.ts';
import { historyList, labelList, message, MESSAGE_FIELDS, messageList, profile } from './schema.ts';

const API = `${GMAIL_API}/gmail/v1/users/me`;
const LIST_PAGE = 500;
const HISTORY_PAGE = 100;
/** Quota units of one request (plan 2, section 3). Everything else costs 1. */
const COST = { history: 2, list: 5, get: 20, content: 60 };
/** Mail with one of these is in no mailbox, and none of them can be tracked. */
const EXCLUDED = new Set(['TRASH', 'SPAM', 'DRAFT']);

export function createGmailSession(deps: ApiDeps): FeedSession {
  const client = createApiClient(GMAIL, deps);
  let labels: Promise<{ id: string; name: string }[]> | null = null;

  const listing = async (label: string, cursor: GmailCursor) => {
    const query = new URLSearchParams({ labelIds: label, q: `after:${cursor.after}`, maxResults: String(LIST_PAGE), ...(cursor.page ? { pageToken: cursor.page } : {}) });
    try {
      const { data } = await client.json(`${API}/messages?${query}`, messageList, { cost: COST.list });
      return { items: data.messages.map(({ id }): FeedItem => ({ id, state: null })), next: data.nextPageToken };
    } catch (error) {
      if (cursor.page && isRefused(error, 400)) throw expired();
      throw error;
    }
  };

  const history = async (cursor: GmailCursor): Promise<{ items: FeedItem[]; next: GmailCursor; done: boolean }> => {
    const query = new URLSearchParams({ startHistoryId: cursor.start, maxResults: String(HISTORY_PAGE), ...(cursor.page ? { pageToken: cursor.page } : {}) });
    try {
      const { data } = await client.json(`${API}/history?${query}`, historyList, { cost: COST.history });
      const ids = data.history.flatMap((r) => [
        ...r.messages.map(({ id }) => id), ...[r.messagesAdded, r.messagesDeleted, r.labelsAdded, r.labelsRemoved].flatMap((list) => list.map((change) => change.message.id)),
      ]);
      const next = data.nextPageToken === undefined ? { start: data.historyId } : { start: cursor.start, page: data.nextPageToken };
      return { items: [...new Set(ids)].map((id) => ({ id, state: null })), next, done: data.nextPageToken === undefined };
    } catch (error) {
      if (isRefused(error, 404)) throw expired();
      // Page tokens live shorter than the start id. What was read already is named once more, which changes nothing.
      if (cursor.page && isRefused(error, 400)) return history({ start: cursor.start });
      throw error;
    }
  };

  return {
    async resolveMailbox(path) {
      const known = await (labels ??= client.json(`${API}/labels`, labelList).then(({ data }) => data.labels));
      const label = known.find(({ id }) => id === path) ?? known.find(({ name }) => name === path);
      if (!label || EXCLUDED.has(label.id)) throw new MailtrixError('mailbox_missing', 'Gmail has no such label');
      return label.id;
    },
    async begin(_label, since) {
      const { data, response } = await client.json(`${API}/profile`, profile);
      return { cursor: encodeCursor({ start: data.historyId, after: Math.floor(since.getTime() / 1000) }), serverTime: serverTime(response, deps.clock) };
    },
    async page(label, text) {
      const cursor = decodeCursor(text);
      if (cursor.after === undefined) {
        const { items, next, done } = await history(cursor);
        return { items, next: encodeCursor(next), done };
      }
      const { items, next } = await listing(label, cursor);
      return { items, next: encodeCursor(next === undefined ? { start: cursor.start } : { ...cursor, page: next }), done: next === undefined };
    },
    state: (id) => unlessGone(async () => {
      const url = `${API}/messages/${encodeURIComponent(id)}`;
      let { data } = await client.json(`${url}?format=minimal`, message, { cost: COST.get });
      if (data.threadId === undefined || data.internalDate === undefined) {
        ({ data } = await client.json(`${url}?format=full&fields=${encodeURIComponent(MESSAGE_FIELDS)}`, message, { cost: COST.content }));
      }
      return toState(data);
    }),
    source: (id, _sizeHint, maxBytes) => unlessGone(async () => {
      // Base64 needs four characters for three bytes. The rest is room for the JSON around it.
      const limit = Math.ceil(maxBytes / 3) * 4 + 1024;
      const response = await client.get(`${API}/messages/${encodeURIComponent(id)}?format=raw&fields=raw`, { cost: COST.content, maxBytes: limit, truncate: true });
      return readRaw(response.body, maxBytes);
    }),
  };
}

function toState({ threadId, internalDate, sizeEstimate, labelIds }: ReturnType<typeof message.parse>): FeedState {
  if (internalDate === undefined) throw new MailtrixError('protocol_error', 'Gmail left out when a message was received');
  return {
    threadId: threadId ?? null, receivedAt: new Date(Number(internalDate)), size: sizeEstimate ?? null, seen: !labelIds.includes('UNREAD'), flagged: labelIds.includes('STARRED'),
    mailboxIds: labelIds.some((label) => EXCLUDED.has(label)) ? [] : labelIds,
  };
}

/** `raw` of a JSON answer that may have been cut off in the middle. */
export function readRaw(json: string, maxBytes: number): { bytes: Uint8Array; complete: boolean } {
  const start = /"raw"\s*:\s*"/.exec(json);
  if (!start) throw new MailtrixError('protocol_error', 'Gmail left out the source of a message');
  const encoded = /^[A-Za-z0-9_+/-]*/.exec(json.slice(start.index + start[0].length))![0];
  const bytes = Buffer.from(encoded, 'base64url');
  // A complete text ends with a quote, or with padding that may be escaped.
  const closed = json.length > start.index + start[0].length + encoded.length;
  return { bytes: bytes.subarray(0, maxBytes), complete: closed && bytes.length <= maxBytes };
}

async function unlessGone<T>(request: () => Promise<T>): Promise<T | null> {
  try {
    return await request();
  } catch (error) {
    if (isRefused(error, 404)) return null;
    throw error;
  }
}
const isRefused = (error: unknown, status: number) => error instanceof ApiRefusal && error.status === status;
const expired = () => new MailtrixError('cursor_expired', 'Gmail no longer knows the stored position');
