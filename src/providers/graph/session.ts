import { MailtrixError } from '../../domain/errors.ts';
import type { FeedSession } from '../../domain/ports.ts';
import type { FeedItem, FeedState } from '../../domain/types.ts';
import { ApiRefusal, createApiClient, serverTime, type ApiDeps } from '../api-client.ts';
import { GRAPH, IMMUTABLE_IDS } from './errors.ts';
import { resolveFolder } from './folders.ts';
import { API, checkedLink, decodeCursor, encodeCursor } from './links.ts';
import { deltaPage, folder, message, MESSAGE_FIELDS, type GraphMessage } from './schema.ts';

const PAGE = { prefer: `${IMMUTABLE_IDS}, odata.maxpagesize=100` };

export function createGraphSession(deps: ApiDeps): FeedSession {
  const client = createApiClient(GRAPH, deps);
  return {
    resolveMailbox: (path) => resolveFolder(client, path),
    /** The first round lists the whole folder, because a filter would cut it. The engine leaves out what is too old. */
    async begin(folderId) {
      const at = `${API}/mailFolders/${encodeURIComponent(folderId)}`;
      const { response } = await client.json(`${at}?$select=id`, folder).catch(asMissingFolder);
      return { cursor: encodeCursor({ listing: true, link: `${at}/messages/delta?$select=${MESSAGE_FIELDS}` }), serverTime: serverTime(response, deps.clock) };
    },
    async page(folderId, cursor) {
      const { listing, link } = decodeCursor(cursor, folderId);
      const { data } = await client.json(link, deltaPage, { headers: PAGE }).catch((error: unknown) => {
        if (error instanceof ApiRefusal && (error.status === 410 || /^(syncStateNotFound|resyncRequired)$/i.test(error.reason ?? ''))) {
          throw new MailtrixError('cursor_expired', 'Microsoft Graph no longer knows the stored position');
        }
        return asMissingFolder(error);
      });
      const [next, end] = [data['@odata.nextLink'], data['@odata.deltaLink']];
      const following = next ?? end;
      if (following === undefined) throw new MailtrixError('protocol_error', 'Microsoft Graph ended a page without a link');
      return {
        items: data.value.map((item): FeedItem => ({ id: item.id, state: listing ? completeState(item) : null })),
        next: encodeCursor({ listing: listing && next !== undefined, link: checkedLink(following, ['graph.delta'], folderId) }), done: next === undefined,
      };
    },
    async state(id) {
      const answer = await unlessGone(() => client.json(`${API}/messages/${encodeURIComponent(id)}?$select=${MESSAGE_FIELDS}`, message));
      return answer && toState(answer.data);
    },
    async source(id, _sizeHint, maxBytes) {
      const response = await unlessGone(() => client.get(`${API}/messages/${encodeURIComponent(id)}/$value`, { maxBytes, truncate: true, headers: { accept: '*/*' } }));
      return response && { bytes: response.bytes ?? Buffer.from(response.body), complete: response.truncated !== true };
    },
  };
}

/** Null unless every field is there: then the state is asked for. */
function completeState(item: GraphMessage): FeedState | null {
  const { isRead, isDraft, conversationId, receivedDateTime, parentFolderId, flag } = item;
  const partial = [isRead, isDraft, conversationId, receivedDateTime, parentFolderId, flag].includes(undefined);
  return '@removed' in item || partial ? null : toState(item);
}

function toState({ conversationId, receivedDateTime, isRead, isDraft, parentFolderId, flag }: GraphMessage): FeedState {
  if (receivedDateTime === undefined || parentFolderId === undefined) throw new MailtrixError('protocol_error', 'Microsoft Graph left out where a message is or when it was received');
  return {
    threadId: conversationId ?? null, receivedAt: new Date(receivedDateTime), size: null, seen: isRead ?? false, flagged: flag?.flagStatus === 'flagged',
    mailboxIds: isDraft ? [] : [parentFolderId], inInbox: null,
  };
}

async function unlessGone<T>(request: () => Promise<T>): Promise<T | null> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof ApiRefusal && error.status === 404) return null;
    throw error;
  }
}

function asMissingFolder(error: unknown): never {
  if (error instanceof ApiRefusal && error.status === 404) throw new MailtrixError('mailbox_missing', 'the folder no longer exists');
  throw error;
}
