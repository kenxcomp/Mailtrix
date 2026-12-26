import type { OutboundChannelKind } from '../../domain/contracts/enums.ts';
import type { TelegramSecret, UrlSecret } from '../../domain/contracts/oauth.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Clock, HttpRequest, HttpResponse, HttpTransport } from '../../domain/ports.ts';
import type { ChannelConfig, NotificationPayload } from '../../domain/types.ts';
import { feishu } from './feishu.ts';
import { outcomeOf, outcomeOfError, type ChannelAdapter, type Head, type Outcome } from './outcome.ts';
import { telegram } from './telegram.ts';
import { webhook } from './webhook.ts';

/** The checked secret of one channel, with its kind. */
export type LoadedSecret = { kind: 'webhook' | 'feishu'; value: UrlSecret } | { kind: 'telegram'; value: TelegramSecret };

const ADAPTERS = { webhook, telegram, feishu } satisfies Record<OutboundChannelKind, unknown>;

/** One request, without a retry. Throws only when `signal` ended it. */
export async function sendOutbound(
  deps: { http: HttpTransport; clock: Clock; timeoutMs: number }, channel: ChannelConfig, secret: LoadedSecret, message: NotificationPayload, signal: AbortSignal,
): Promise<Outcome> {
  const adapter = ADAPTERS[secret.kind] as ChannelAdapter<UrlSecret | TelegramSecret>;
  let head: Head | null = null;
  try {
    const request = adapter.request(message, secret.value, channel.settings, deps.clock.now());
    return outcomeOf(await ask(deps, request, signal, (answered) => { head = answered; }), adapter, deps.clock.now());
  } catch (error) {
    if (signal.aborted) throw error instanceof MailtrixError ? error : new MailtrixError('timeout', 'the request was stopped');
    return outcomeOfError(error, head, adapter, deps.clock.now());
  }
}

/** The service has the whole time to answer from the moment the request is written, however long the connection took. */
async function ask({ http, timeoutMs }: { http: HttpTransport; timeoutMs: number }, request: HttpRequest, signal: AbortSignal, answered: (head: Head) => void): Promise<HttpResponse> {
  const late = new AbortController();
  const start = () => setTimeout(() => late.abort(), timeoutMs);
  let timer = start();
  const written = () => { clearTimeout(timer); timer = start(); };
  try { return await http({ ...request, progress: { written, answered } }, AbortSignal.any([signal, late.signal])); } finally { clearTimeout(timer); }
}
