/** At most `size` at once, in the order in which they asked. */
export class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];
  constructor(size: number) { this.#free = size; }

  /** Resolves with what gives the place back. Rejects when the signal aborts before there is one. */
  async take(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.#free > 0) this.#free -= 1;
    else {
      await new Promise<void>((resolve, reject) => {
        const enter = () => { signal.removeEventListener('abort', leave); resolve(); };
        const leave = () => { this.#waiting.splice(this.#waiting.indexOf(enter), 1); reject(signal.reason); };
        this.#waiting.push(enter);
        signal.addEventListener('abort', leave, { once: true });
      });
    }
    let isHeld = true;
    return () => {
      if (!isHeld) return;
      isHeld = false;
      const next = this.#waiting.shift();
      if (next) next(); else this.#free += 1;
    };
  }
}
