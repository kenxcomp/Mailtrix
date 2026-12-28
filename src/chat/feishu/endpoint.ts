import { FEISHU_SOCKET_CODES, FEISHU_SOCKET_DOMAINS, type ChatHost } from '../../domain/contracts/chat-names.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { Secret } from '../../domain/secret.ts';
import { callVendor, objectOf } from '../vendor-call.ts';
import type { FeishuDeps } from './token.ts';

/** Where the long connection goes. The address lets anybody take the messages of the app, so it is a secret. */
export interface Endpoint { url: Secret; service: number; pingMs: number }

/** Asks for the address of one connection (plan 4B, section 3). */
export async function askEndpoint(deps: FeishuDeps & { host: ChatHost }, signal: AbortSignal): Promise<Endpoint> {
  const response = await callVendor(deps, { url: `${deps.origin}/callback/ws/endpoint`, method: 'POST', json: { AppID: deps.app.app_id, AppSecret: deps.app.app_secret } }, signal);
  if (response.status === 429 || response.status >= 500) throw busy();
  const { code, data } = objectOf(response) as { code?: unknown; data?: { URL?: unknown; ClientConfig?: unknown } | null };
  if (code === FEISHU_SOCKET_CODES.authFailed || code === FEISHU_SOCKET_CODES.forbidden) throw new MailtrixError('auth_failed', 'Feishu does not accept the app, or it has no long connection');
  if (code === FEISHU_SOCKET_CODES.tooManyConnections) throw new MailtrixError('conflict', 'the app has too many long connections');
  if (code !== FEISHU_SOCKET_CODES.ok) throw busy();
  const url = checkedUrl(data?.URL, deps.host);
  const secret = new Secret(url.href);
  deps.register(secret, 'socket');
  return { url: secret, service: Number(url.searchParams.get('service_id')), pingMs: pingOf(data?.ClientConfig) ?? LIMITS.chatPingDefaultMs };
}
const busy = () => new MailtrixError('network_error', 'Feishu does not work at the moment');

function checkedUrl(value: unknown, host: ChatHost): URL {
  let url: URL | null = null;
  try { url = typeof value === 'string' ? new URL(value) : null; } catch { /* The same as below. */ }
  // Only this check keeps an answer from sending the program somewhere else.
  if (!url || url.protocol !== 'wss:' || !url.hostname.endsWith(FEISHU_SOCKET_DOMAINS[host]) || url.username !== '' || url.password !== '' || !/^-?\d{1,10}$/.test(url.searchParams.get('service_id') ?? '')) {
    throw new MailtrixError('protocol_error', 'Feishu named an address for the long connection that is not allowed');
  }
  return url;
}

/** The time between two pings, in the limits of this program. Null if the server says nothing about it. */
export function pingOf(config: unknown): number | null {
  const seconds = (config as { PingInterval?: unknown } | null | undefined)?.PingInterval;
  return typeof seconds === 'number' && Number.isFinite(seconds) ? Math.min(Math.max(seconds * 1000, LIMITS.chatPingMinMs), LIMITS.chatPingMaxMs) : null;
}
