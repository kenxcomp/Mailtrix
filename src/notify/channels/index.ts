import type { OutboundChannelKind } from '../../domain/contracts/enums.ts';
import type { TelegramSecret, UrlSecret } from '../../domain/contracts/oauth.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Clock, HttpTransport } from '../../domain/ports.ts';
import type { ChannelConfig, NotificationPayload } from '../../domain/types.ts';
import { feishu } from './feishu.ts';
import { outcomeOf, outcomeOfError, type ChannelAdapter, type Outcome } from './outcome.ts';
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
  try {
    const request = adapter.request(message, secret.value, channel.settings, deps.clock.now());
    return outcomeOf(await deps.http(request, AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs)])), adapter, deps.clock.now());
  } catch (error) {
    if (signal.aborted) throw error instanceof MailtrixError ? error : new MailtrixError('timeout', 'the request was stopped');
    return outcomeOfError(error);
  }
}
