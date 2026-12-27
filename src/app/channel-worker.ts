import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../credentials/redactor.ts';
import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import type { Clock, CredentialStore, HttpTransport, NotifierChannel } from '../domain/ports.ts';
import { sendOutbound } from '../notify/channels/index.ts';
import type { Claimed, DeliveryPoint, NativeStore, OutboundStore } from '../notify/delivery.ts';
import { deliverDue } from '../notify/dispatcher.ts';
import { formatNotification } from '../notify/format.ts';
import { deliverOutbound } from '../notify/outbound.ts';
import { listChannels } from '../storage/channel-store.ts';
import type { NotificationStorage } from '../storage/notification-claim.ts';
import type { Owner } from '../storage/writer.ts';
import { loadChannelSecret } from './channel-loader.ts';
import type { EngineCheckpoint } from './engine.ts';

export interface DeliverDeps {
  db: DatabaseSync; clock: Clock; http: HttpTransport; credentials: CredentialStore; redactor: Redactor;
  /** Shows what goes to the channel `native`, whatever its own id is. */
  notifier: NotifierChannel;
  timings: { nativeMs: number; outboundMs: number };
}
export interface ChannelDeps extends DeliverDeps {
  store: NotificationStorage;
  reach: (name: EngineCheckpoint, accountId: string, channelId: string) => Promise<void>;
}

/** Deliveries of one account through one channel. Accounts and channels never wait for each other here. */
export interface ChannelDelivery {
  /** Ids of the channels that are enabled now. */
  enabled(): string[];
  deliver(owner: Owner, channelId: string, signal: AbortSignal, stop: AbortSignal): Promise<void>;
  nextDue(accountId: string, channelId: string): number | null;
}

/** Shows everything on this computer that is due in one store. */
export const deliverHere = <C extends Claimed>({ notifier, timings }: DeliverDeps, store: NativeStore<C>, checkpoint: (point: DeliveryPoint) => Promise<void>, signal: AbortSignal, stop: AbortSignal): Promise<void> =>
  deliverDue({ store, channel: notifier, timeoutMs: timings.nativeMs, checkpoint }, signal, stop);

/** Sends everything that is due in one store to a service. */
export const deliverOutside = <C extends Claimed>(deps: DeliverDeps, store: OutboundStore<C>, checkpoint: (point: DeliveryPoint) => Promise<void>, signal: AbortSignal, stop: AbortSignal): Promise<void> => deliverOutbound({
  store, checkpoint, loadSecret: (channel) => loadChannelSecret(deps, channel),
  send: (channel, secret, message, ends) => sendOutbound({ http: deps.http, clock: deps.clock, timeoutMs: deps.timings.outboundMs }, channel, secret, message, ends),
}, signal, stop);

export function createChannelDelivery(deps: ChannelDeps): ChannelDelivery {
  const { db, store } = deps;
  /** The text of an alert is made here, under the setup that the claim found. */
  const claim = async (owner: Owner, channelId: string): ReturnType<NativeStore['claim']> => {
    const found = await store.claim(owner, channelId);
    return found?.kind === 'claimed' ? { kind: 'claimed', id: found.notification.id, channel: found.channel, payload: formatNotification(found.notification, found.channel.content) } : found;
  };
  return {
    enabled: () => listChannels(db).filter((channel) => channel.enabled).map(({ id }) => id),
    nextDue: (accountId, channelId) => store.nextDue(accountId, channelId),
    deliver(owner, channelId, signal, stop) {
      const checkpoint = (point: DeliveryPoint) => deps.reach(`notify.${point}`, owner.id, channelId);
      const common = { claim: () => claim(owner, channelId), markSent: (id: number) => store.markSent(owner, id) };
      // An alert stays on this computer here, so it is not checked a second time.
      if (channelId === NATIVE_CHANNEL_ID) return deliverHere(deps, { ...common, markFailed: (id) => store.markFailed(owner, id) }, checkpoint, signal, stop);
      return deliverOutside(deps, {
        ...common, authorize: ({ id, channel }) => store.authorize(owner, id, channel), retryLater: (id, askedMs) => store.retryLater(owner, id, askedMs),
        postpone: (id, waitMs) => store.postpone(owner, id, waitMs), reject: (id, reason) => store.reject(owner, id, reason),
      }, checkpoint, signal, stop);
    },
  };
}
