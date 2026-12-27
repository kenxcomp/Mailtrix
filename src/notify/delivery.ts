import type { NotificationFailureReason } from '../domain/contracts/enums.ts';
import type { ChannelConfig, NotificationPayload } from '../domain/types.ts';

/** Deliveries of one kind through one channel. Alerts of an account and reports of all schedules have a store each, and share the loops. */

/** A row that was taken. `payload` was made under the setup of `channel`. */
export interface Claimed { id: number; payload: NotificationPayload; channel: ChannelConfig }

/** `C` can hold more, for the check before the delivery. */
export interface ClaimStore<C extends Claimed> {
  /** Checks the next due row against the current state and takes or suppresses it. Null when none is due. */
  claim(): Promise<({ kind: 'claimed' } & C) | { kind: 'suppressed' } | null>;
  markSent(id: number): Promise<void>;
}
/** The transaction directly before the delivery. False: nothing may be sent, and the row is decided again. */
type Authorize<C> = (claimed: C) => Promise<boolean>;

export interface NativeStore<C extends Claimed = Claimed> extends ClaimStore<C> {
  /** Attempts made so far, or null when no attempt is left. */
  markFailed(id: number): Promise<number | null>;
  /** Only where a text has to be checked again, although it stays on this computer. */
  authorize?: Authorize<C>;
}
export interface OutboundStore<C extends Claimed = Claimed> extends ClaimStore<C> {
  authorize: Authorize<C>;
  /** `askedMs` is what the service asked to wait. */
  retryLater(id: number, askedMs: number | null): Promise<void>;
  /** Not counted as an attempt. */
  postpone(id: number, waitMs: number): Promise<void>;
  reject(id: number, reason: NotificationFailureReason): Promise<void>;
}

export type DeliveryPoint = 'claimed' | 'suppressed' | 'before_authorize' | 'after_authorize' | 'delivered';
