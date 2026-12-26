import { createHash, randomUUID } from 'node:crypto';
import type { Clock } from '../../src/domain/ports.ts';
import type { VendorHost, VendorNet, VendorReply, VendorRequest } from './vendor-net.ts';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GRAPH_SCOPE = 'https://graph.microsoft.com/Mail.Read';

interface Grant { mailbox: string; clientId: string; scope: string }
interface PendingCode extends Grant { challenge: string; redirectUri: string }
interface DeviceLogin { grant: Grant; tenant: string; polls: number; answer: 'pending' | 'approved' | { error: string } }
export interface BrowserChoice {
  /** The mailbox that logs in. Defaults to `login_hint`. */
  mailbox?: string;
  /** The scopes the user grants, space separated. Defaults to the requested ones. */
  scope?: string;
  /** The user or the server declines with this `error`. */
  error?: string;
}

/** The login of Google (`gmail`) or Microsoft (`outlook`). Issues the tokens that the fake API of the same vendor accepts. */
export class FakeOAuth {
  readonly host: VendorHost;
  readonly provider: 'gmail' | 'outlook';
  /** Google refuses a token request without this secret. Null accepts none. */
  clientSecret: string | null = 'google-client-secret-fixture';
  tokenLifetimeS = 3600;
  /** Whether a refresh returns a new refresh token. The old one keeps working, as with both vendors. */
  rotates: boolean;
  /** Overrides for the token answer. `null` leaves the field out. */
  answer: { scope?: string | null; refresh_token?: string | null } = {};
  /** Every token ever issued, and every code and verifier seen. For canary scans. */
  readonly secrets = new Set<string>();
  readonly deviceLogins = new Map<string, DeviceLogin>();
  deviceAnswer: { interval?: number | null; expires_in?: number; verification_uri?: string; message?: string } = {};
  readonly #clock: Clock;
  readonly #access = new Map<string, Grant & { expiresAt: number }>();
  readonly #refresh = new Map<string, Grant>();
  readonly #codes = new Map<string, PendingCode>();

  private constructor(provider: 'gmail' | 'outlook', clock: Clock, host: VendorHost) {
    this.provider = provider;
    this.rotates = provider === 'outlook';
    this.#clock = clock;
    this.host = host;
  }
  static async start(net: VendorNet, provider: 'gmail' | 'outlook', clock: Clock): Promise<FakeOAuth> {
    let self: FakeOAuth | null = null;
    const host = await net.host(provider === 'gmail' ? 'https://oauth2.googleapis.com' : 'https://login.microsoftonline.com', (request) => self!.#handle(request));
    self = new FakeOAuth(provider, clock, host);
    return self;
  }

  /** What the user's browser does with the printed URL. Returns the final page of the loopback receiver. */
  async browse(url: string, choice: BrowserChoice = {}): Promise<{ status: number; body: string; redirect: URL }> {
    const redirect = this.redirectFor(url, choice);
    const response = await fetch(redirect);
    return { status: response.status, body: await response.text(), redirect };
  }

  /** The address the browser would be sent to, for tests that change it. Throws when the authorization request is wrong. */
  redirectFor(url: string, choice: BrowserChoice = {}): URL {
    const { origin, pathname, searchParams: q } = new URL(url);
    const expected = this.provider === 'gmail' ? /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth$/ : /^https:\/\/login\.microsoftonline\.com\/[^/]+\/oauth2\/v2\.0\/authorize$/;
    if (!expected.test(origin + pathname)) throw new Error('unexpected authorization endpoint');
    const need = (name: string) => { const all = q.getAll(name); if (all.length !== 1 || !all[0]) throw new Error(`authorization parameter ${name} missing or repeated`); return all[0]; };
    if (need('response_type') !== 'code' || need('code_challenge_method') !== 'S256') throw new Error('unsupported authorization request');
    const redirect = new URL(need('redirect_uri'));
    const loopback = this.provider === 'gmail' ? '127.0.0.1' : 'localhost';
    if (redirect.protocol !== 'http:' || redirect.hostname !== loopback || redirect.pathname !== '/' || redirect.port === '') throw new Error('unexpected redirect address');
    redirect.searchParams.set('state', need('state'));
    if (choice.error) { redirect.searchParams.set('error', choice.error); return redirect; }
    const code = `code-${randomUUID()}`;
    this.secrets.add(code);
    this.#codes.set(code, {
      mailbox: choice.mailbox ?? need('login_hint'), clientId: need('client_id'), scope: choice.scope ?? need('scope'), challenge: need('code_challenge'), redirectUri: need('redirect_uri'),
    });
    redirect.searchParams.set('code', code);
    return redirect;
  }

  approveDevice(userCode: string, mailbox: string, scope?: string): void {
    const login = this.#deviceByUserCode(userCode);
    login.grant.mailbox = mailbox;
    if (scope) login.grant.scope = scope;
    login.answer = 'approved';
  }
  failDevice(userCode: string, error: string): void { this.#deviceByUserCode(userCode).answer = { error }; }

  /** The mailbox of a valid access token, or null for an API answer of 401. */
  mailboxOf(authorization: string | undefined): string | null {
    const grant = this.#access.get(/^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? '');
    return grant && grant.expiresAt > this.#clock.now().getTime() ? grant.mailbox : null;
  }
  /** Whether a valid access token carries one of these scopes. The prefix of the vendor may be missing in the grant. */
  allows(authorization: string | undefined, ...anyOf: string[]): boolean {
    const grant = this.#access.get(/^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? '');
    const short = (scope: string) => scope.slice(scope.lastIndexOf('/') + 1).toLowerCase();
    const granted = grant?.scope.split(' ').map(short) ?? [];
    return anyOf.some((scope) => granted.includes(short(scope)));
  }
  /** Tokens for an account that a test puts into the store without a login. */
  issue(mailbox: string, clientId = 'client-fixture', scope?: string): { access_token: string; refresh_token: string; expires_at: number; scope: string } {
    const grant = { mailbox, clientId, scope: scope ?? (this.provider === 'gmail' ? GMAIL_SCOPE : `${GRAPH_SCOPE} offline_access`) };
    return { access_token: this.#newAccess(grant), refresh_token: this.#newRefresh(grant), expires_at: this.#clock.now().getTime() + this.tokenLifetimeS * 1000, scope: grant.scope };
  }
  /** Every later refresh gets `invalid_grant`. Access tokens stay valid unless `access` is set. */
  revoke(mailbox: string, { access = false } = {}): void {
    for (const [token, grant] of this.#refresh) if (grant.mailbox === mailbox) this.#refresh.delete(token);
    if (access) this.expireAccess(mailbox);
  }
  /** The API answers 401 to all access tokens issued so far. */
  expireAccess(mailbox?: string): void {
    for (const [token, grant] of this.#access) if (mailbox === undefined || grant.mailbox === mailbox) this.#access.delete(token);
  }
  tokenRequests(grantType?: string): URLSearchParams[] {
    return this.host.requests.filter((r) => r.url.pathname.endsWith('/token') && r.method === 'POST').map((r) => new URLSearchParams(r.body))
      .filter((form) => grantType === undefined || form.get('grant_type') === grantType);
  }

  #deviceByUserCode(userCode: string): DeviceLogin {
    const login = this.deviceLogins.get(userCode);
    if (!login) throw new Error('no device login with this code');
    return login;
  }
  #newAccess(grant: Grant): string {
    const token = `access-${randomUUID()}`;
    this.secrets.add(token);
    this.#access.set(token, { ...grant, expiresAt: this.#clock.now().getTime() + this.tokenLifetimeS * 1000 });
    return token;
  }
  #newRefresh(grant: Grant): string {
    const token = `refresh-${randomUUID()}`;
    this.secrets.add(token);
    this.#refresh.set(token, { ...grant });
    return token;
  }

  #handle(request: VendorRequest): VendorReply {
    const { method, url, headers } = request;
    if (method !== 'POST' || !/^application\/x-www-form-urlencoded\b/.test(headers['content-type'] ?? '')) return refuse('invalid_request', 'only form posts');
    const form = new URLSearchParams(request.body);
    for (const name of form.keys()) if (form.getAll(name).length > 1) return refuse('invalid_request', 'repeated parameter');
    if (this.provider === 'gmail') return url.pathname === '/token' ? this.#token(form, null) : { status: 404, json: { error: 'not_found' } };
    const match = /^\/([^/]+)\/oauth2\/v2\.0\/(token|devicecode)$/.exec(url.pathname);
    if (!match) return { status: 404, json: { error: 'not_found' } };
    if (form.has('client_secret')) return refuse('invalid_client', 'AADSTS700025: a public client must not send a secret', 401);
    return match[2] === 'token' ? this.#token(form, match[1]!) : this.#startDevice(form, match[1]!);
  }

  #token(form: URLSearchParams, tenant: string | null): VendorReply {
    if (tenant === null && this.clientSecret !== null && form.get('client_secret') !== this.clientSecret) return refuse('invalid_client', 'the client secret is missing or wrong', 401);
    switch (form.get('grant_type')) {
      case 'authorization_code': {
        const code = this.#codes.get(form.get('code') ?? '');
        this.#codes.delete(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (verifier !== '') this.secrets.add(verifier);
        if (!code || code.clientId !== form.get('client_id') || code.redirectUri !== form.get('redirect_uri') || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
          || createHash('sha256').update(verifier).digest('base64url') !== code.challenge) return refuse('invalid_grant', 'malformed auth code');
        return this.#tokens(code, true);
      }
      case 'refresh_token': {
        const grant = this.#refresh.get(form.get('refresh_token') ?? '');
        if (!grant || grant.clientId !== form.get('client_id')) return refuse('invalid_grant', 'the token was expired or revoked');
        return this.#tokens(grant, this.rotates);
      }
      case 'urn:ietf:params:oauth:grant-type:device_code': return this.#pollDevice(form, tenant);
      default: return refuse('unsupported_grant_type', 'unknown grant type');
    }
  }

  #tokens(grant: Grant, withRefresh: boolean): VendorReply {
    const answer: Record<string, unknown> = { access_token: this.#newAccess(grant), token_type: 'Bearer', expires_in: this.tokenLifetimeS, scope: grant.scope };
    if (withRefresh) answer['refresh_token'] = this.#newRefresh(grant);
    for (const [name, value] of Object.entries(this.answer)) {
      if (value === null) delete answer[name];
      else answer[name] = value;
    }
    return { json: answer };
  }

  #startDevice(form: URLSearchParams, tenant: string): VendorReply {
    const deviceCode = `device-${randomUUID()}`;
    const userCode = `UC${String(this.deviceLogins.size + 1).padStart(6, '0')}`;
    this.secrets.add(deviceCode);
    this.deviceLogins.set(userCode, { grant: { mailbox: '', clientId: form.get('client_id') ?? '', scope: form.get('scope') ?? '' }, tenant, polls: 0, answer: 'pending' });
    this.#deviceCodes.set(deviceCode, userCode);
    const { interval = 5, expires_in = 900, verification_uri = 'https://microsoft.com/devicelogin', message = 'VENDOR-MESSAGE-CANARY' } = this.deviceAnswer;
    return { json: { device_code: deviceCode, user_code: userCode, verification_uri, expires_in, message, ...(interval === null ? {} : { interval }) } };
  }
  readonly #deviceCodes = new Map<string, string>();

  #pollDevice(form: URLSearchParams, tenant: string | null): VendorReply {
    const login = this.deviceLogins.get(this.#deviceCodes.get(form.get('device_code') ?? '') ?? '');
    if (!login || login.tenant !== tenant || login.grant.clientId !== form.get('client_id')) return refuse('bad_verification_code', 'unknown device code');
    login.polls += 1;
    if (login.answer === 'pending') return refuse('authorization_pending', 'waiting for the user');
    return login.answer === 'approved' ? this.#tokens(login.grant, true) : refuse(login.answer.error, 'ended');
  }
}

function refuse(error: string, description: string, status = 400): VendorReply { return { status, json: { error, error_description: description } }; }
