import type { OAuthProviderKind } from './enums.ts';
import { GMAIL_API, GRAPH_API } from './oauth.ts';

/**
 * Frozen list of the requests a mail provider session may send (plan 2, section 8). The link check of the Graph
 * adapter and the check of the request logs in the tests use this one matcher.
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
  if (method !== 'GET' || !URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.origin !== ORIGINS[provider] || url.username !== '' || url.password !== '' || url.hash !== '') return null;
  for (const [kind, pattern] of PATHS[provider]) {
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
