import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ChannelConfig, NotificationPayload } from '../domain/types.ts';
import type { LoadedSecret } from './channels/index.ts';
import type { Outcome } from './channels/outcome.ts';
import type { Claimed, DeliveryPoint, OutboundStore } from './delivery.ts';

export interface OutboundDeps<C extends Claimed> {
  store: OutboundStore<C>;
  loadSecret: (channel: ChannelConfig) => Promise<LoadedSecret>;
  send: (channel: ChannelConfig, secret: LoadedSecret, message: NotificationPayload, signal: AbortSignal) => Promise<Outcome>;
  checkpoint: (point: DeliveryPoint) => Promise<void>;
}

/**
 * Sends everything that is due through one channel. Waiting times are stored and not slept here, so
 * this ends when nothing is due now. `signal` interrupts, `stop` ends it before the next one.
 */
export async function deliverOutbound<C extends Claimed>(deps: OutboundDeps<C>, signal: AbortSignal, stop: AbortSignal): Promise<void> {
  const { store, checkpoint } = deps;
  while (!signal.aborted && !stop.aborted) {
    const claim = await store.claim();
    if (!claim) return;
    if (claim.kind === 'suppressed') { await checkpoint('suppressed'); continue; }
    const { id, payload, channel } = claim;
    await checkpoint('claimed');
    const secret = await deps.loadSecret(channel).catch((error: unknown) => {
      if (error instanceof MailtrixError) return error;
      throw error;
    });
    if (secret instanceof MailtrixError) {
      if (secret.code === 'credential_missing') await store.reject(id, 'credential_missing');
      else await store.postpone(id, LIMITS.channelCredentialWaitMs);
      continue;
    }
    // Loading took time, so the setup is checked again. A change after this transaction does not recall the attempt.
    await checkpoint('before_authorize');
    if (!(await store.authorize(claim))) continue;
    await checkpoint('after_authorize');
    let outcome: Outcome;
    try {
      outcome = await deps.send(channel, secret, payload, signal);
    } catch (error) {
      // Stopped in the middle: the row stays `sending`, and the next start decides like after a crash.
      if (signal.aborted) return;
      throw error;
    }
    await checkpoint('delivered');
    if (outcome.kind === 'retry') await store.retryLater(id, outcome.retryAfterMs);
    else if (outcome.kind === 'rejected') await store.reject(id, 'channel_rejected');
    else await store.markSent(id);
  }
}
