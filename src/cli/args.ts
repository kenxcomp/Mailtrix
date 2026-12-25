import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { MailtrixError } from '../domain/errors.ts';

export type Options = ParseArgsOptionsConfig;

/** Values of one command line. Messages never repeat a value: it may be a secret typed in the wrong place. */
export class Args {
  readonly #values: Record<string, unknown>;
  readonly #positionals: string[];

  /** `positionals` names what the command expects, in order. */
  constructor(argv: string[], options: Options, positionals: readonly string[] = []) {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    } catch {
      throw usage(argv.some((arg) => /^--?(p|pass|password|key|api-key|token|secret)(=|$)/i.test(arg))
        ? 'secrets are not accepted as arguments; use the prompt or the matching --...-stdin option'
        : 'unknown option or missing option value; see mailtrix --help');
    }
    this.#values = parsed.values;
    this.#positionals = parsed.positionals;
    if (this.#positionals.length < positionals.length) throw usage(`missing argument: ${positionals[this.#positionals.length]}`);
    if (this.#positionals.length > positionals.length) throw usage('too many arguments');
  }

  positional(index: number): string { return this.#positionals[index]!; }
  flag(name: string): boolean { return this.#values[name] === true; }
  text(name: string): string | undefined { return this.#values[name] as string | undefined; }
  list(name: string): string[] | undefined { return this.#values[name] as string[] | undefined; }
  required(name: string): string {
    const value = this.text(name);
    if (value === undefined) throw usage(`missing option: --${name}`);
    return value;
  }
  number(name: string): number | undefined {
    const value = this.text(name);
    if (value === undefined) return undefined;
    if (!/^-?\d{1,15}$/.test(value)) throw usage(`--${name} must be a whole number`);
    return Number(value);
  }
}

export function usage(message: string): MailtrixError { return new MailtrixError('invalid_input', message); }

/** Only the fields that were given, for functions with optional properties. */
export function given<T extends object>(values: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as T;
}
