/**
 * Whether the engine still runs. `stop` asks for an orderly end, `abort` cuts off everything that is
 * waiting. After `kill` nothing may be written any more, as if the process had died.
 */
export class Vitals {
  readonly #stop = new AbortController();
  readonly #abort = new AbortController();
  #cause: { error: unknown } | null = null;
  #reject!: (error: unknown) => void;
  /** Rejects when the engine dies. */
  readonly death = new Promise<never>((_resolve, reject) => { this.#reject = reject; });

  constructor() { this.death.catch(() => {}); }

  get stop(): AbortSignal { return this.#stop.signal; }
  get abort(): AbortSignal { return this.#abort.signal; }
  /** Why the engine died, or null while it lives. */
  get cause(): { error: unknown } | null { return this.#cause; }

  requestStop(): void { this.#stop.abort(); }
  cutOff(): void { this.#stop.abort(); this.#abort.abort(); }
  kill(error: unknown): void {
    this.#cause ??= { error };
    this.#reject(error);
    this.cutOff();
  }
  assertAlive = (): void => { if (this.#cause) throw this.#cause.error; };
}
