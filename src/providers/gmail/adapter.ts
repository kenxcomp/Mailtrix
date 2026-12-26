import { GMAIL_API } from '../../domain/contracts/oauth.ts';
import type { Clock, FeedProviderAdapter, HttpTransport } from '../../domain/ports.ts';
import { createApiClient, type ApiDeps } from '../api-client.ts';
import { GMAIL } from './errors.ts';
import type { GmailPacers } from './pacing.ts';
import { profile } from './schema.ts';
import { createGmailSession } from './session.ts';

/** The address of the mailbox that logged in. */
export async function readGmailAddress(deps: ApiDeps): Promise<string> {
  const { data } = await createApiClient(GMAIL, deps).json(`${GMAIL_API}/gmail/v1/users/me/profile`, profile);
  return data.emailAddress;
}

export function createGmailAdapter({ http, clock, timeoutMs, pacers }: { http: HttpTransport; clock: Clock; timeoutMs: number; pacers: GmailPacers }): FeedProviderAdapter {
  return {
    kind: 'gmail',
    connect: (account, tokens, signal) => createGmailSession({ http, clock, tokens, signal, timeoutMs, pace: pacers.forAccount(account.id, signal) }),
  };
}
