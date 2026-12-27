import { setTimeout as delay } from 'node:timers/promises';
import type { NotifierChannel } from '../domain/ports.ts';
import type { NotificationPayload } from '../domain/types.ts';
import type { Claimed, DeliveryPoint, NativeStore } from './delivery.ts';

const RETRY_DELAY_MS = 200;

export interface DispatchDeps<C extends Claimed> { store: NativeStore<C>; channel: NotifierChannel; timeoutMs: number; checkpoint: (point: DeliveryPoint) => Promise<void> }

/** Shows everything that is due on this computer, one after the other. `signal` interrupts, `stop` ends it before the next one. */
export async function deliverDue<C extends Claimed>({ store, channel, timeoutMs, checkpoint }: DispatchDeps<C>, signal: AbortSignal, stop: AbortSignal = signal): Promise<void> {
  while (!signal.aborted && !stop.aborted) {
    const claim = await store.claim();
    if (!claim) return;
    if (claim.kind === 'suppressed') { await checkpoint('suppressed'); continue; }
    const { id, payload } = claim;
    await checkpoint('claimed');
    if (store.authorize) {
      await checkpoint('before_authorize');
      if (!(await store.authorize(claim))) continue;
      await checkpoint('after_authorize');
    }
    const outcome = await deliver(channel, payload, timeoutMs, signal);
    // Stopped in the middle: the row stays `sending`, and the next start decides like after a crash.
    if (outcome === 'stopped') return;
    await checkpoint('delivered');
    if (outcome !== 'failed') { await store.markSent(id); continue; }
    const attempts = await store.markFailed(id);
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
