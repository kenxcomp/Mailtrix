import type { FeishuAppSecret } from '../../domain/contracts/chat-schemas.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Clock } from '../../domain/ports.ts';
import { Secret } from '../../domain/secret.ts';
import { callVendor, objectOf, type CallDeps } from '../vendor-call.ts';

/** No token lives longer. One that seems to means that the clock was set back. */
const LIFE_MS = 2 * 60 * 60 * 1000;

export interface FeishuDeps extends CallDeps {
  origin: string; app: FeishuAppSecret; clock: Clock;
  /** Learns a token or the address of a connection before anybody uses it. */
  register: (secret: Secret, what: 'access' | 'socket') => void;
}

/** The `tenant_access_token` of the app. In memory only, and one request at a time. */
export class FeishuToken {
  readonly #deps: FeishuDeps;
  #token: { value: string; until: number } | null = null;
  #asking: Promise<string> | null = null;
  constructor(deps: FeishuDeps) { this.#deps = deps; }

  /** `spent`: a token that the service did not accept. */
  async get(signal: AbortSignal, spent?: string): Promise<string> {
    const now = this.#deps.clock.now().getTime();
    const known = this.#token;
    if (known && known.value !== spent && known.until - LIMITS.chatTokenMarginMs > now && known.until - now <= LIFE_MS) return known.value;
    return this.#asking ??= this.#ask(signal).finally(() => { this.#asking = null; });
  }

  async #ask(signal: AbortSignal): Promise<string> {
    const { origin, app, clock, register } = this.#deps;
    const asked = clock.now().getTime();
    const response = await callVendor(this.#deps, { url: `${origin}/open-apis/auth/v3/tenant_access_token/internal`, method: 'POST', json: { app_id: app.app_id, app_secret: app.app_secret } }, signal);
    if (response.status === 429 || response.status >= 500) throw new MailtrixError('network_error', 'Feishu does not work at the moment', { requestSent: false });
    const { code, tenant_access_token: value, expire } = objectOf(response);
    // No message was sent yet, whatever this answer says.
    if (code !== 0) throw new MailtrixError('auth_failed', 'Feishu does not accept the app id and the app secret', { requestSent: false });
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(value) || typeof expire !== 'number' || !(expire > 0)) throw new MailtrixError('protocol_error', 'Feishu sent an answer that cannot be read', { requestSent: false });
    register(new Secret(value), 'access');
    this.#token = { value, until: asked + Math.min(expire * 1000, LIFE_MS) };
    return value;
  }
}
