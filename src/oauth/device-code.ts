import { z } from 'zod';
import type { LoginPrompt } from '../app/login.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { DEVICE_CODE_HOSTS, oauthEndpoints } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';
import { Secret } from '../domain/secret.ts';
import { oauthFailure, OAuthRefusal } from './errors.ts';
import { requestedScopes } from './scopes.ts';
import { parseJson, postForm, readTokens, requestTokens, type OAuthClient, type OAuthDeps, type TokenAnswer } from './token-endpoint.ts';

const startSchema = z.object({
  device_code: z.string().min(1), user_code: z.string().regex(/^[A-Za-z0-9-]{4,32}$/), verification_uri: z.string(),
  expires_in: z.number().positive(), interval: z.number().positive().nullish(),
});

/** Shows a code that the user types on any device, and asks until the login is finished. */
export async function deviceCodeLogin(deps: OAuthDeps, client: OAuthClient, prompt: (prompt: LoginPrompt) => void, signal: AbortSignal | undefined): Promise<TokenAnswer> {
  const { clock, redactor } = deps;
  const response = await postForm(deps, oauthEndpoints('outlook', client.tenant).deviceCode!, { client_id: client.clientId, scope: requestedScopes('outlook', client.policy) }, signal);
  if (response.status !== 200) throw oauthFailure(response, clock.now());
  const start = startSchema.safeParse(parseJson(response.body));
  if (!start.success) throw new MailtrixError('oauth_failed', 'the login service gave an unexpected answer');
  const { device_code: deviceCode, user_code: userCode, expires_in: expiresIn } = start.data;
  redactor.register(new Secret(deviceCode), `${client.slot}:device_code`);
  const verificationUri = checkedAddress(start.data.verification_uri);
  // Whoever sees the device code can finish the login, and both texts are printed.
  if ([userCode, verificationUri].some((shown) => redactor.redact(shown) !== shown)) throw new MailtrixError('oauth_failed', 'the login service gave an unexpected answer');
  const deadline = clock.now().getTime() + Math.min(expiresIn * 1000, LIMITS.deviceCodeWaitMs);
  prompt({ kind: 'device_code', userCode, verificationUri, expiresAt: new Date(deadline) });

  let interval = start.data.interval ? start.data.interval * 1000 : LIMITS.deviceCodeIntervalMs;
  for (;;) {
    const left = deadline - clock.now().getTime();
    if (left > 0) await clock.sleep(Math.min(interval, left), signal);
    if (clock.now().getTime() >= deadline) throw expired();
    try {
      return readTokens(deps, client, await requestTokens(deps, client, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }, signal));
    } catch (error) {
      if (!(error instanceof MailtrixError) || signal?.aborted) throw error;
      if (error instanceof OAuthRefusal) {
        if (error.reason === 'slow_down') interval += LIMITS.deviceCodeSlowDownMs;
        else if (error.reason === 'expired_token') throw expired();
        else if (error.reason !== 'authorization_pending') throw error;
      } else if (error.retryable) interval = Math.max(interval * 2, error.retryAfterMs ?? 0);
      else throw error;
    }
  }
}

function expired(): MailtrixError { return new MailtrixError('timeout', 'the login was not finished in time'); }

/** The user is sent there, so only the known pages of the vendor are shown. */
function checkedAddress(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : null;
  const known = url?.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && (DEVICE_CODE_HOSTS as readonly string[]).includes(url.hostname);
  if (!url || !known) throw new MailtrixError('oauth_failed', 'the login service named an unknown address for the code');
  return url.href;
}
