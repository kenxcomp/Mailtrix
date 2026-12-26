import type { NotificationFailureReason } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ChannelConfig, NotificationPayload } from '../domain/types.ts';
import type { LoadedSecret } from './channels/index.ts';
import type { Outcome } from './channels/outcome.ts';
import type { ClaimStore, NotifyCheckpoint, Owner } from './dispatcher.ts';
import { formatNotification } from './format.ts';

export interface OutboundStore extends ClaimStore {
  /** The transaction directly before the request. False: nothing may be sent, and the row is decided again. */
  authorize(owner: Owner, id: number, channel: ChannelConfig): Promise<boolean>;
  /** `askedMs` is what the service asked to wait. */
  retryLater(owner: Owner, id: number, askedMs: number | null): Promise<void>;
  /** Not counted as an attempt. */
  postpone(owner: Owner, id: number, waitMs: number): Promise<void>;
  reject(owner: Owner, id: number, reason: NotificationFailureReason): Promise<void>;
}
export type OutboundCheckpoint = NotifyCheckpoint | 'notify.before_authorize' | 'notify.after_authorize';

export interface OutboundDeps {
  store: OutboundStore;
  loadSecret: (channel: ChannelConfig) => Promise<LoadedSecret>;
  send: (channel: ChannelConfig, secret: LoadedSecret, message: NotificationPayload, signal: AbortSignal) => Promise<Outcome>;
  checkpoint: (name: OutboundCheckpoint) => Promise<void>;
}

/**
 * Sends everything that is due for one account through one channel. Waiting times are stored and not slept here, so
 * this ends when nothing is due now. `signal` interrupts, `stop` ends it before the next one.
 */
export async function deliverOutbound(deps: OutboundDeps, owner: Owner, channelId: string, signal: AbortSignal, stop: AbortSignal): Promise<void> {
  const { store, checkpoint } = deps;
  while (!signal.aborted && !stop.aborted) {
    const claim = await store.claim(owner, channelId);
    if (!claim) return;
    if (claim.kind === 'suppressed') { await checkpoint('notify.suppressed'); continue; }
    const { notification, channel } = claim;
    await checkpoint('notify.claimed');
    const secret = await deps.loadSecret(channel).catch((error: unknown) => {
      if (error instanceof MailtrixError) return error;
      throw error;
    });
    if (secret instanceof MailtrixError) {
      if (secret.code === 'credential_missing') await store.reject(owner, notification.id, 'credential_missing');
      else await store.postpone(owner, notification.id, LIMITS.channelCredentialWaitMs);
      continue;
    }
    // Loading took time, so the setup is checked again. A change after this transaction does not recall the attempt.
    await checkpoint('notify.before_authorize');
    if (!(await store.authorize(owner, notification.id, channel))) continue;
    await checkpoint('notify.after_authorize');
    let outcome: Outcome;
    try {
      outcome = await deps.send(channel, secret, formatNotification(notification, channel.content), signal);
    } catch (error) {
      // Stopped in the middle: the row stays `sending`, and the next start decides like after a crash.
      if (signal.aborted) return;
      throw error;
    }
    await checkpoint('notify.delivered');
    if (outcome.kind === 'retry') await store.retryLater(owner, notification.id, outcome.retryAfterMs);
    else if (outcome.kind === 'rejected') await store.reject(owner, notification.id, 'channel_rejected');
    else await store.markSent(owner, notification.id);
  }
}
