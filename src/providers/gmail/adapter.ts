import { GMAIL_API } from '../../domain/contracts/oauth.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { Clock, FeedProviderAdapter, HttpTransport } from '../../domain/ports.ts';
import { createApiClient, type ApiDeps } from '../api-client.ts';
import { GMAIL } from './errors.ts';
import { Pacer } from './pacing.ts';
import { profile } from './schema.ts';
import { createGmailSession } from './session.ts';

/** The address of the mailbox that logged in. */
export async function readGmailAddress(deps: ApiDeps): Promise<string> {
  const { data } = await createApiClient(GMAIL, deps).json(`${GMAIL_API}/gmail/v1/users/me/profile`, profile);
  return data.emailAddress;
}

/** Keep one for the life of the process: it counts what each account has used of Gmail's quota. */
export function createGmailAdapter({ http, clock, timeoutMs }: { http: HttpTransport; clock: Clock; timeoutMs: number }): FeedProviderAdapter {
  const pacers = new Map<string, Pacer>();
  return {
    kind: 'gmail',
    connect(account, tokens, signal) {
      let pacer = pacers.get(account.id);
      if (!pacer) pacers.set(account.id, pacer = new Pacer(clock, LIMITS.gmailUnitsPerMinute));
      return createGmailSession({ http, clock, tokens, signal, timeoutMs, pace: (cost) => pacer.spend(cost, signal) });
    },
  };
}
