import type { OAuthProviderKind } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccessTokens, Clock, FeedProviderAdapter, HttpTransport } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { UnexplainedRefusal } from '../providers/api-client.ts';
import { createGmailAdapter, readGmailAddress } from '../providers/gmail/adapter.ts';
import { GmailPacers } from '../providers/gmail/pacing.ts';
import { createGraphAdapter, readInboxId } from '../providers/graph/adapter.ts';

export const REQUEST_TIMEOUT_MS = 60_000;

/** What storage and the change-feed engine have to know about a provider. */
export interface FeedProvider {
  adapter: FeedProviderAdapter;
  /** Content keys are `<prefix>:<message id>`. */
  prefix: string;
  /** A listing gives ids only, the newest first. */
  newestFirst: boolean;
}

/** `pacers`: those of the process, if something else asks Gmail as well. */
export function createFeedProviders({ pacers, ...deps }: { http: HttpTransport; clock: Clock; timeoutMs: number; pacers?: GmailPacers }): Record<OAuthProviderKind, FeedProvider> {
  return {
    gmail: { adapter: createGmailAdapter({ ...deps, pacers: pacers ?? new GmailPacers(deps.clock) }), prefix: 'gmail', newestFirst: true },
    outlook: { adapter: createGraphAdapter(deps), prefix: 'graph', newestFirst: false },
  };
}

export const refusesAccount = (error: MailtrixError): boolean => error instanceof UnexplainedRefusal;

/** The mailbox behind a fresh login: the Gmail address or the id of the Outlook inbox folder. */
export function readIdentity(provider: OAuthProviderKind, deps: { http: HttpTransport; clock: Clock }, token: Secret, signal: AbortSignal | undefined): Promise<string> {
  const refused = () => Promise.reject(new MailtrixError('oauth_failed', 'the mail service does not accept the new login'));
  const tokens: AccessTokens = { get: () => Promise.resolve(token), replace: refused };
  const api = { ...deps, tokens, signal: signal ?? new AbortController().signal, timeoutMs: REQUEST_TIMEOUT_MS };
  return provider === 'gmail' ? readGmailAddress(api) : readInboxId(api);
}
