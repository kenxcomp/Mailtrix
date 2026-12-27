import type { OAuthProviderKind } from './enums.ts';
import { FEISHU_HOSTS, GMAIL_API, GRAPH_API, TELEGRAM_API } from './oauth.ts';
import { policyCovers, type WritePolicy } from './writes.ts';

/**
 * Frozen list of the requests a mail provider session may send (plan 2, section 8). The link check of the Graph
 * adapter and the check of the request logs in the tests use this one matcher. Writes have their own one below.
 */
export type VendorRequestKind =
  | 'gmail.profile' | 'gmail.labels' | 'gmail.history' | 'gmail.messages' | 'gmail.message'
  | 'graph.folders' | 'graph.folder' | 'graph.child_folders' | 'graph.delta' | 'graph.message' | 'graph.source' | 'graph.attachments';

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
    ['graph.attachments', new RegExp(`^/v1\\.0/me/messages/${ID}/attachments$`, 'i')],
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
  | 'graph.send' | 'graph.draft' | 'graph.move' | 'graph.erase' | 'graph.categories'
  | 'gmail.upload_send' | 'gmail.upload_draft'
  | 'graph.attach' | 'graph.upload_session' | 'graph.send_draft' | 'graph.delete_draft';
/** Allowed only for a message that the writer has made itself, with an id from the answer to its own `graph.draft`. The caller checks that. */
export const OWN_DRAFT_WRITES: ReadonlySet<VendorWriteKind> = new Set(['graph.attach', 'graph.upload_session', 'graph.send_draft', 'graph.delete_draft']);
/** The only query that a write may have, and exactly this one. */
const UPLOAD_QUERY = '?uploadType=multipart';
const UPLOADS: ReadonlySet<VendorWriteKind> = new Set(['gmail.upload_send', 'gmail.upload_draft']);

const WRITES: Record<OAuthProviderKind, readonly (readonly [VendorWriteKind, RegExp, 'POST' | 'PATCH' | 'DELETE', WritePolicy])[]> = {
  gmail: [
    ['gmail.send', /^\/gmail\/v1\/users\/me\/messages\/send$/, 'POST', 'gated_send'],
    ['gmail.draft', /^\/gmail\/v1\/users\/me\/drafts$/, 'POST', 'drafts_only'],
    ['gmail.upload_send', /^\/upload\/gmail\/v1\/users\/me\/messages\/send$/, 'POST', 'gated_send'],
    ['gmail.upload_draft', /^\/upload\/gmail\/v1\/users\/me\/drafts$/, 'POST', 'drafts_only'],
    ['gmail.modify', new RegExp(`^/gmail/v1/users/me/messages/${ID}/modify$`), 'POST', 'triage_actions'],
    ['gmail.trash', new RegExp(`^/gmail/v1/users/me/messages/${ID}/trash$`), 'POST', 'gated_send'],
  ],
  outlook: [
    ['graph.send', /^\/v1\.0\/me\/sendMail$/, 'POST', 'gated_send'],
    ['graph.draft', /^\/v1\.0\/me\/messages$/, 'POST', 'drafts_only'],
    ['graph.move', new RegExp(`^/v1\\.0/me/messages/${ID}/move$`), 'POST', 'triage_actions'],
    ['graph.erase', new RegExp(`^/v1\\.0/me/messages/${ID}/permanentDelete$`), 'POST', 'gated_send'],
    ['graph.categories', new RegExp(`^/v1\\.0/me/messages/${ID}$`), 'PATCH', 'triage_actions'],
    ['graph.attach', new RegExp(`^/v1\\.0/me/messages/${ID}/attachments$`), 'POST', 'drafts_only'],
    ['graph.upload_session', new RegExp(`^/v1\\.0/me/messages/${ID}/attachments/createUploadSession$`), 'POST', 'drafts_only'],
    ['graph.send_draft', new RegExp(`^/v1\\.0/me/messages/${ID}/send$`), 'POST', 'gated_send'],
    ['graph.delete_draft', new RegExp(`^/v1\\.0/me/messages/${ID}$`), 'DELETE', 'drafts_only'],
  ],
};

/**
 * The frozen list of requests that change something at a provider (plan 3 and plan 4A, section 8). Null when the request
 * is not on it, has another query than its own, or needs a higher policy. A Graph move to the trash is a deletion: the
 * caller checks the destination. The caller also keeps `OWN_DRAFT_WRITES` to its own drafts.
 */
export function matchVendorWrite(provider: OAuthProviderKind, method: string, address: string, policy: WritePolicy): { kind: VendorWriteKind; id: string | null } | null {
  const allowed = WRITES[provider].filter(([, , verb, needed]) => verb === method && policyCovers(policy, needed));
  if (!URL.canParse(address)) return null;
  const match = find(allowed.map(([kind, pattern]) => [kind, pattern] as const), provider, address);
  return match && new URL(address).search === (UPLOADS.has(match.kind) ? UPLOAD_QUERY : '') ? match : null;
}

const UPLOAD_ORIGINS: ReadonlySet<string> = new Set(['https://outlook.office.com', 'https://outlook.office365.com']);
/**
 * Whether Graph may be asked to take the pieces of a file at this address, which came from `graph.upload_session`. Its
 * query holds the permission: the address is a secret, is used exactly as given and gets no `Authorization` header.
 */
export function isGraphUploadAddress(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return UPLOAD_ORIGINS.has(url.origin) && url.pathname.startsWith('/api/') && url.username === '' && url.password === '' && url.hash === '';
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

export type ChatRequestKind =
  | 'telegram.getMe' | 'telegram.getWebhookInfo' | 'telegram.getUpdates' | 'telegram.sendMessage' | 'telegram.getFile' | 'telegram.file'
  | 'feishu.endpoint' | 'feishu.token' | 'feishu.bot' | 'feishu.send' | 'feishu.resource';

const TOKEN = '\\d{1,20}:[A-Za-z0-9_-]{10,200}';
const TELEGRAM_CALL = new RegExp(`^/bot${TOKEN}/(getMe|getWebhookInfo|getUpdates|sendMessage|getFile)$`);
const TELEGRAM_FILE = new RegExp(`^/file/bot${TOKEN}/(?!.*\\.\\.)[A-Za-z0-9_./-]{1,500}$`);
const FEISHU_CALLS: readonly (readonly [ChatRequestKind, 'GET' | 'POST', RegExp, RegExp])[] = [
  ['feishu.endpoint', 'POST', /^\/callback\/ws\/endpoint$/, /^$/],
  ['feishu.token', 'POST', /^\/open-apis\/auth\/v3\/tenant_access_token\/internal$/, /^$/],
  ['feishu.bot', 'GET', /^\/open-apis\/bot\/v3\/info$/, /^$/],
  ['feishu.send', 'POST', /^\/open-apis\/im\/v1\/messages$/, /^\?receive_id_type=chat_id$/],
  ['feishu.resource', 'GET', /^\/open-apis\/im\/v1\/messages\/[A-Za-z0-9_-]{1,200}\/resources\/[A-Za-z0-9_-]{1,300}$/, /^\?type=(?:file|image)$/],
];

/**
 * The frozen list of the requests of a chat bot (plan 4B, section 8). Null when one is not on it. Channels have requests
 * of their own. A Telegram address holds the token, so nobody may write it anywhere.
 */
export function matchChatRequest(method: string, address: string): ChatRequestKind | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.username !== '' || url.password !== '' || url.hash !== '') return null;
  if (url.origin === TELEGRAM_API) {
    if (url.search !== '') return null;
    if (method === 'GET') return TELEGRAM_FILE.test(url.pathname) ? 'telegram.file' : null;
    const call = method === 'POST' ? TELEGRAM_CALL.exec(url.pathname)?.[1] : undefined;
    return call === undefined ? null : `telegram.${call}` as ChatRequestKind;
  }
  if (!FEISHU_HOSTS.some((host) => url.origin === `https://${host}`)) return null;
  return FEISHU_CALLS.find(([, verb, path, query]) => verb === method && path.test(url.pathname) && query.test(url.search))?.[0] ?? null;
}
