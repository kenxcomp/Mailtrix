import { setTimeout as delay } from 'node:timers/promises';
import type { NotifierChannel } from '../domain/ports.ts';
import type { ChannelConfig, NotificationPayload } from '../domain/types.ts';
import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import { formatNotification, type ClaimedNotice } from './format.ts';

const RETRY_DELAY_MS = 200;

export interface Owner { id: string; generation: string }
export interface ClaimStore {
  /** Checks the next due row of the channel against the current state and takes or suppresses it. Null when none is due. */
  claim(owner: Owner, channelId: string): Promise<{ kind: 'claimed'; notification: ClaimedNotice; channel: ChannelConfig } | { kind: 'suppressed' } | null>;
  markSent(owner: Owner, id: number): Promise<void>;
}
export interface NativeStore extends ClaimStore {
  /** Attempts made so far, or null when no attempt is left. */
  markFailed(owner: Owner, id: number): Promise<number | null>;
}
export type NotifyCheckpoint = 'notify.claimed' | 'notify.delivered' | 'notify.suppressed';

export interface DispatchDeps { store: NativeStore; channel: NotifierChannel; timeoutMs: number; checkpoint: (name: NotifyCheckpoint) => Promise<void> }

/** Shows everything that is due for one account on this computer, one after the other. `signal` interrupts, `stop` ends it before the next one. */
export async function deliverDue({ store, channel, timeoutMs, checkpoint }: DispatchDeps, owner: Owner, signal: AbortSignal, stop: AbortSignal = signal): Promise<void> {
  while (!signal.aborted && !stop.aborted) {
    const claim = await store.claim(owner, NATIVE_CHANNEL_ID);
    if (!claim) return;
    if (claim.kind === 'suppressed') { await checkpoint('notify.suppressed'); continue; }
    await checkpoint('notify.claimed');
    const outcome = await deliver(channel, formatNotification(claim.notification, claim.channel.content), timeoutMs, signal);
    // Stopped in the middle: the row stays `sending`, and the next start decides like after a crash.
    if (outcome === 'stopped') return;
    await checkpoint('notify.delivered');
    if (outcome !== 'failed') { await store.markSent(owner, claim.notification.id); continue; }
    const attempts = await store.markFailed(owner, claim.notification.id);
    if (attempts !== null) await delay(RETRY_DELAY_MS * attempts, undefined, { signal }).catch(() => { /* The loop condition ends it. */ });
  }
}

/** A notification that timed out may have been shown, so it counts as sent and is not repeated. */
async function deliver(channel: NotifierChannel, payload: NotificationPayload, timeoutMs: number, signal: AbortSignal): Promise<'sent' | 'failed' | 'stopped'> {
  const timeout = new AbortController();
  const both = AbortSignal.any([signal, timeout.signal]);
  let timer: NodeJS.Timeout | undefined;
  const ended = new Promise<'ended'>((resolve) => {
    timer = setTimeout(() => timeout.abort(), timeoutMs);
    both.addEventListener('abort', () => resolve('ended'), { once: true });
  });
  try {
    const outcome = await Promise.race([Promise.resolve(channel.deliver(payload, both)).then(() => 'sent' as const, () => 'failed' as const), ended]);
    if (!both.aborted) return outcome === 'ended' ? 'sent' : outcome;
    return timeout.signal.aborted ? 'sent' : outcome === 'sent' ? 'sent' : 'stopped';
  } finally {
    clearTimeout(timer);
  }
}
