import type { Clock } from '../domain/ports.ts';

/** A wish to run something. Asking again before it starts changes nothing. */
export class Bell {
  #ringing = false;
  #wake: (() => void) | null = null;
  ring(): void { this.#ringing = true; this.#wake?.(); }
  /** Until it rings, `ms` pass on the clock (null: no limit) or the signal aborts. */
  async wait(clock: Clock, ms: number | null, signal: AbortSignal): Promise<void> {
    if (!this.#ringing && !signal.aborted) {
      const done = new AbortController();
      const rung = new Promise<void>((resolve) => { this.#wake = resolve; });
      const aborted = new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true, signal: done.signal }); });
      const slept = ms === null ? [] : [clock.sleep(Math.max(0, ms), done.signal).catch(() => {})];
      await Promise.race([rung, aborted, ...slept]);
      this.#wake = null;
      done.abort();
    }
    this.#ringing = false;
  }
}
