import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../credentials/redactor.ts';
import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import type { Clock, CredentialStore, HttpTransport, NotifierChannel } from '../domain/ports.ts';
import { sendOutbound } from '../notify/channels/index.ts';
import { deliverDue } from '../notify/dispatcher.ts';
import { deliverOutbound } from '../notify/outbound.ts';
import { listChannels } from '../storage/channel-store.ts';
import type { NotificationStorage } from '../storage/notification-claim.ts';
import type { Owner } from '../storage/writer.ts';
import { loadChannelSecret } from './channel-loader.ts';
import type { EngineCheckpoint } from './engine.ts';

export interface ChannelDeps {
  db: DatabaseSync; store: NotificationStorage; clock: Clock; http: HttpTransport; credentials: CredentialStore; redactor: Redactor;
  /** Shows the notifications of the channel `native`, whatever its own id is. */
  notifier: NotifierChannel;
  timings: { nativeMs: number; outboundMs: number };
  reach: (name: EngineCheckpoint, accountId: string, channelId: string) => Promise<void>;
}

/** Deliveries of one account through one channel. Accounts and channels never wait for each other here. */
export interface ChannelDelivery {
  /** Ids of the channels that are enabled now. */
  enabled(): string[];
  deliver(owner: Owner, channelId: string, signal: AbortSignal, stop: AbortSignal): Promise<void>;
  nextDue(accountId: string, channelId: string): number | null;
}

export function createChannelDelivery(deps: ChannelDeps): ChannelDelivery {
  const { db, store, clock, http, notifier, timings } = deps;
  return {
    enabled: () => listChannels(db).filter((channel) => channel.enabled).map(({ id }) => id),
    nextDue: (accountId, channelId) => store.nextDue(accountId, channelId),
    deliver(owner, channelId, signal, stop) {
      const checkpoint = (name: EngineCheckpoint) => deps.reach(name, owner.id, channelId);
      if (channelId === NATIVE_CHANNEL_ID) return deliverDue({ store, channel: notifier, timeoutMs: timings.nativeMs, checkpoint }, owner, signal, stop);
      return deliverOutbound({
        store, checkpoint, loadSecret: (channel) => loadChannelSecret(deps, channel),
        send: (channel, secret, message, ends) => sendOutbound({ http, clock, timeoutMs: timings.outboundMs }, channel, secret, message, ends),
      }, owner, channelId, signal, stop);
    },
  };
}
