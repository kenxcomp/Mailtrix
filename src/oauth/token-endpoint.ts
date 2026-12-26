import { z } from 'zod';
import type { Redactor } from '../credentials/redactor.ts';
import type { OAuthProviderKind } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { oauthEndpoints } from '../domain/contracts/oauth.ts';
import type { WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, HttpResponse, HttpTransport } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import { ask } from '../providers/ask.ts';
import { oauthFailure } from './errors.ts';
import { requestedScopes } from './scopes.ts';

const REQUEST_TIMEOUT_MS = 30_000;

export interface OAuthDeps { http: HttpTransport; clock: Clock; redactor: Redactor }
/** The app registration a request speaks for, and the policy whose scopes it asks for. `slot` names the account's secrets in the redactor. */
export interface OAuthClient { provider: OAuthProviderKind; tenant: string | null; clientId: string; clientSecret: Secret | null; slot: string; policy: WritePolicy }

export interface TokenAnswer {
  accessToken: Secret; refreshToken: Secret | null; expiresAt: number;
  /** Null when the answer does not name them. */
  scopes: string[] | null;
}

const seconds = z.union([z.number(), z.string().regex(/^\d{1,9}$/).transform(Number)]).pipe(z.number().positive().max(1e9));
const answerSchema = z.object({
  access_token: z.string().min(1), expires_in: seconds, refresh_token: z.string().min(1).nullish(), scope: z.string().nullish(),
  token_type: z.string().regex(/^bearer$/i).nullish(),
});

/** A form post. Only the token and the device-code endpoint are ever addressed this way. */
export function postForm({ http }: OAuthDeps, url: string, form: Record<string, string>, signal: AbortSignal | undefined): Promise<HttpResponse> {
  return ask(http, {
    url, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString(),
    maxResponseBytes: LIMITS.oauthResponseMaxBytes, direct: false,
  }, signal, REQUEST_TIMEOUT_MS);
}

export function requestTokens(deps: OAuthDeps, client: OAuthClient, grant: Record<string, string>, signal: AbortSignal | undefined): Promise<HttpResponse> {
  const google = client.provider === 'gmail';
  return postForm(deps, oauthEndpoints(client.provider, client.tenant).token, {
    client_id: client.clientId, ...grant,
    // A public Microsoft client is refused when it sends a secret.
    ...(google && client.clientSecret ? { client_secret: client.clientSecret.reveal() } : {}),
  }, signal);
}

/** What a refresh asks for. Null for Google, where it keeps the scopes of the login. */
const refreshScope = ({ provider, policy }: OAuthClient): string | null => (provider === 'outlook' ? requestedScopes(provider, policy) : null);
export function refreshGrant(client: OAuthClient, refreshToken: Secret): Record<string, string> {
  const scope = refreshScope(client);
  return { grant_type: 'refresh_token', refresh_token: refreshToken.reveal(), ...(scope === null ? {} : { scope }) };
}
/** The scopes of a refreshed token. An answer that does not name them means those that were asked for (RFC 6749, 5.1), else the `stored` ones. */
export const refreshedScopes = (client: OAuthClient, { scopes }: TokenAnswer, stored: string[]): string[] => scopes ?? refreshScope(client)?.split(' ') ?? stored;

/** Throws `OAuthRefusal` for a definite refusal and a retryable error otherwise. */
export function readTokens({ clock, redactor }: OAuthDeps, client: OAuthClient, response: HttpResponse): TokenAnswer {
  if (response.status !== 200) throw oauthFailure(response, clock.now());
  const answer = answerSchema.safeParse(parseJson(response.body));
  if (!answer.success) throw new MailtrixError('protocol_error', 'the login service gave an unexpected answer');
  const { access_token, refresh_token, expires_in, scope } = answer.data;
  const accessToken = new Secret(access_token);
  const refreshToken = refresh_token ? new Secret(refresh_token) : null;
  redactor.register(accessToken, `${client.slot}:access_token`);
  if (refreshToken) redactor.register(refreshToken, `${client.slot}:refresh_token`);
  return { accessToken, refreshToken, expiresAt: clock.now().getTime() + expires_in * 1000, scopes: scope == null ? null : scope.split(/\s+/).filter(Boolean) };
}

export function parseJson(body: string): unknown {
  try { return JSON.parse(body); } catch { return null; }
}
