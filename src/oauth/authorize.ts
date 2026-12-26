import { AUTHORIZE_PARAMS, oauthEndpoints } from '../domain/contracts/oauth.ts';
import { requestedScopes } from './scopes.ts';
import type { OAuthClient } from './token-endpoint.ts';

/** The address for the browser. It holds no secret: the challenge does not reveal the verifier. */
export function authorizeUrl(client: OAuthClient, request: { redirectUri: string; address: string; state: string; challenge: string }): string {
  const url = new URL(oauthEndpoints(client.provider, client.tenant).authorize);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: client.clientId, redirect_uri: request.redirectUri, scope: requestedScopes(client.provider, client.policy), state: request.state,
    code_challenge: request.challenge, code_challenge_method: 'S256', login_hint: request.address, ...AUTHORIZE_PARAMS[client.provider],
  }).toString();
  return url.href;
}
