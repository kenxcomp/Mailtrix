import type { OAuthLogin } from '../app/login.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { OAUTH_SCOPES } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';
import { authorizeUrl } from './authorize.ts';
import { deviceCodeLogin } from './device-code.ts';
import { OAuthRefusal } from './errors.ts';
import { receiveCode } from './loopback.ts';
import { createPkce } from './pkce.ts';
import { readTokens, requestTokens, type OAuthClient, type OAuthDeps, type TokenAnswer } from './token-endpoint.ts';

/** One login of the user, up to the tokens. Checks nothing about them and stores nothing. */
export async function runLogin(deps: OAuthDeps, client: OAuthClient, address: string, login: OAuthLogin): Promise<TokenAnswer> {
  const { signal } = login;
  const stopped = () => new MailtrixError('oauth_failed', 'the login was stopped');
  if (signal?.aborted) throw stopped();
  try {
    return await (login.method === 'device_code' ? deviceCodeLogin(deps, client, login.prompt, signal) : browserLogin(deps, client, address, login));
  } catch (error) {
    if (signal?.aborted) throw stopped();
    throw error instanceof OAuthRefusal ? new MailtrixError('oauth_failed', error.message) : error;
  }
}

async function browserLogin(deps: OAuthDeps, client: OAuthClient, address: string, { prompt, signal }: OAuthLogin): Promise<TokenAnswer> {
  const { state, verifier, challenge } = createPkce();
  deps.redactor.register(verifier, `${client.slot}:verifier`);
  const receiver = await receiveCode(client.provider, state);
  const { redirectUri } = receiver;
  const timer = new AbortController();
  let code;
  try {
    const waited = deps.clock.sleep(LIMITS.loopbackWaitMs, signal ? AbortSignal.any([signal, timer.signal]) : timer.signal)
      .then(() => { throw new MailtrixError('timeout', 'the login was not finished in time'); });
    waited.catch(() => {});
    prompt({ kind: 'url', url: authorizeUrl(client, { redirectUri, address, state, challenge }) });
    code = await Promise.race([receiver.answer, waited]);
  } finally {
    timer.abort();
    receiver.close();
  }
  deps.redactor.register(code, `${client.slot}:code`);
  return readTokens(deps, client, await requestTokens(deps, client, {
    grant_type: 'authorization_code', code: code.reveal(), redirect_uri: redirectUri, code_verifier: verifier.reveal(),
    ...(client.provider === 'outlook' ? { scope: OAUTH_SCOPES.outlook.requested } : {}),
  }, signal));
}
