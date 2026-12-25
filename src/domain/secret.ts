import { inspect } from 'node:util';

const REDACTED = '[REDACTED]';

/** Holds a credential. Every implicit conversion to text is redacted. */
export class Secret {
  readonly #value: string;
  constructor(value: string) { this.#value = value; }
  /** Call only in the IMAP adapter, LLM clients, the Keychain store and the redactor. */
  reveal(): string { return this.#value; }
  toString(): string { return REDACTED; }
  toJSON(): string { return REDACTED; }
  [Symbol.toPrimitive](): string { return REDACTED; }
  [inspect.custom](): string { return REDACTED; }
}
