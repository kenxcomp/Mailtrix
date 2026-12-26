import { LIMITS } from '../../domain/contracts/limits.ts';
import type { Clock } from '../../domain/ports.ts';

const MINUTE_MS = 60_000;

/** Lets requests start only while the costs of the last minute stay within the limit. One per account, whatever its sessions. */
export class Pacer {
  readonly #clock: Clock;
  readonly #perMinute: number;
  #recent: { at: number; cost: number }[] = [];
  constructor(clock: Clock, perMinute: number) { this.#clock = clock; this.#perMinute = perMinute; }

  async spend(cost: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const now = this.#clock.now().getTime();
      // A clock that was set back would otherwise block the account for as long.
      this.#recent = this.#recent.filter(({ at }) => at > now - MINUTE_MS && at <= now);
      let over = this.#recent.reduce((sum, entry) => sum + entry.cost, cost) - this.#perMinute;
      if (over <= 0 || this.#recent.length === 0) { this.#recent.push({ at: now, cost }); return; }
      const free = this.#recent.find((entry) => (over -= entry.cost) <= 0) ?? this.#recent.at(-1)!;
      await this.#clock.sleep(free.at + MINUTE_MS - now, signal);
    }
  }
}

/** Keep one for the life of the process: it counts what each account has used of Gmail's quota, for reading and writing. */
export class GmailPacers {
  readonly #clock: Clock;
  readonly #pacers = new Map<string, Pacer>();
  constructor(clock: Clock) { this.#clock = clock; }

  /** Waits until the cost fits. */
  forAccount(accountId: string, signal: AbortSignal): (cost: number) => Promise<void> {
    let pacer = this.#pacers.get(accountId);
    if (!pacer) this.#pacers.set(accountId, pacer = new Pacer(this.#clock, LIMITS.gmailUnitsPerMinute));
    return (cost) => pacer.spend(cost, signal);
  }
}
