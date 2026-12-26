import type { OAuthProviderKind } from './enums.ts';
import { GMAIL_API, GRAPH_API } from './oauth.ts';
import { policyCovers, type WritePolicy } from './writes.ts';

/**
 * Frozen list of the requests a mail provider session may send (plan 2, section 8). The link check of the Graph
 * adapter and the check of the request logs in the tests use this one matcher. Writes have their own one below.
 */
export type VendorRequestKind =
  | 'gmail.profile' | 'gmail.labels' | 'gmail.history' | 'gmail.messages' | 'gmail.message'
  | 'graph.folders' | 'graph.folder' | 'graph.child_folders' | 'graph.delta' | 'graph.message' | 'graph.source';

export interface VendorRequestMatch { kind: VendorRequestKind; /** Decoded message or folder id, where the path has one. */ id: string | null }

const ID = '([^/]+)';
const QUOTED_ID = "\\('([^/']+)'\\)";
const PATHS: Record<OAuthProviderKind, readonly (readonly [VendorRequestKind, RegExp])[]> = {
  gmail: [
    ['gmail.profile', /^\/gmail\/v1\/users\/me\/profile$/i],
    ['gmail.labels', /^\/gmail\/v1\/users\/me\/labels$/i],
    ['gmail.history', /^\/gmail\/v1\/users\/me\/history$/i],
    ['gmail.messages', /^\/gmail\/v1\/users\/me\/messages$/i],
    ['gmail.message', new RegExp(`^/gmail/v1/users/me/messages/${ID}$`, 'i')],
  ],
  outlook: [
    ['graph.folders', /^\/v1\.0\/me\/mailFolders$/i],
    ['graph.delta', new RegExp(`^/v1\\.0/me/mailFolders${QUOTED_ID}/messages/delta$`, 'i')],
    ['graph.delta', new RegExp(`^/v1\\.0/me/mailFolders/${ID}/messages/delta$`, 'i')],
    ['graph.child_folders', new RegExp(`^/v1\\.0/me/mailFolders/${ID}/childFolders$`, 'i')],
    ['graph.folder', new RegExp(`^/v1\\.0/me/mailFolders/${ID}$`, 'i')],
    ['graph.source', new RegExp(`^/v1\\.0/me/messages/${ID}/\\$value$`, 'i')],
    ['graph.message', new RegExp(`^/v1\\.0/me/messages/${ID}$`, 'i')],
  ],
};
const ORIGINS: Record<OAuthProviderKind, string> = { gmail: GMAIL_API, outlook: GRAPH_API };
/** Path words that are actions or other resources of the API, never ids. */
const NOT_AN_ID = /^(send|import|batchModify|batchDelete|delta|\$count|\$value)$/i;

/** Null when the request is not on the list: other method, origin, user info or path. The query is not looked at. */
export function matchVendorRequest(provider: OAuthProviderKind, method: string, address: string): VendorRequestMatch | null {
  return method === 'GET' ? find(PATHS[provider], provider, address) : null;
}

export type VendorWriteKind =
  | 'gmail.modify' | 'gmail.trash' | 'gmail.send' | 'gmail.draft'
  | 'graph.send' | 'graph.draft' | 'graph.move' | 'graph.erase' | 'graph.categories';

const WRITES: Record<OAuthProviderKind, readonly (readonly [VendorWriteKind, RegExp, 'POST' | 'PATCH', WritePolicy])[]> = {
  gmail: [
    ['gmail.send', /^\/gmail\/v1\/users\/me\/messages\/send$/, 'POST', 'gated_send'],
    ['gmail.draft', /^\/gmail\/v1\/users\/me\/drafts$/, 'POST', 'drafts_only'],
    ['gmail.modify', new RegExp(`^/gmail/v1/users/me/messages/${ID}/modify$`), 'POST', 'triage_actions'],
    ['gmail.trash', new RegExp(`^/gmail/v1/users/me/messages/${ID}/trash$`), 'POST', 'gated_send'],
  ],
  outlook: [
    ['graph.send', /^\/v1\.0\/me\/sendMail$/, 'POST', 'gated_send'],
    ['graph.draft', /^\/v1\.0\/me\/messages$/, 'POST', 'drafts_only'],
    ['graph.move', new RegExp(`^/v1\\.0/me/messages/${ID}/move$`), 'POST', 'triage_actions'],
    ['graph.erase', new RegExp(`^/v1\\.0/me/messages/${ID}/permanentDelete$`), 'POST', 'gated_send'],
    ['graph.categories', new RegExp(`^/v1\\.0/me/messages/${ID}$`), 'PATCH', 'triage_actions'],
  ],
};

/**
 * The frozen list of requests that change something at a provider (plan 3, section 8). Null when the request is not on
 * it, has a query, or needs a higher policy. A Graph move to the trash is a deletion: the caller checks the destination.
 */
export function matchVendorWrite(provider: OAuthProviderKind, method: string, address: string, policy: WritePolicy): { kind: VendorWriteKind; id: string | null } | null {
  const allowed = WRITES[provider].filter(([, , verb, needed]) => verb === method && policyCovers(policy, needed));
  return URL.canParse(address) && new URL(address).search === '' ? find(allowed.map(([kind, pattern]) => [kind, pattern] as const), provider, address) : null;
}

function find<K extends string>(paths: readonly (readonly [K, RegExp])[], provider: OAuthProviderKind, address: string): { kind: K; id: string | null } | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.origin !== ORIGINS[provider] || url.username !== '' || url.password !== '' || url.hash !== '') return null;
  for (const [kind, pattern] of paths) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    if (match[1] === undefined) return { kind, id: null };
    const id = decode(match[1]);
    return id === null || id === '.' || id === '..' || NOT_AN_ID.test(id) ? null : { kind, id };
  }
  return null;
}

function decode(segment: string): string | null {
  try { return decodeURIComponent(segment); } catch { return null; }
}
