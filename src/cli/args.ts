import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { MailtrixError } from '../domain/errors.ts';

export type Options = ParseArgsOptionsConfig;

const SECRET_ARGUMENT = /^--?(p|pass|password|key|api-key|token|secret|client-secret|bot-token|signing-secret|webhook-url)(=|$)/i;

/** `parseArgs` takes a value that starts with a dash for an option, but the id of a Telegram group is negative. */
function joinNegativeNumbers(argv: string[], options: Options): string[] {
  const joined: string[] = [];
  let separated = false;
  for (const arg of argv) {
    const option = joined.at(-1);
    if (!separated && /^-\d+$/.test(arg) && option?.startsWith('--') && options[option.slice(2)]?.type === 'string') joined[joined.length - 1] = `${option}=${arg}`;
    else joined.push(arg);
    separated ||= arg === '--';
  }
  return joined;
}

/** Values of one command line. Messages never repeat a value: it may be a secret typed in the wrong place. */
export class Args {
  readonly #values: Record<string, unknown>;
  readonly #positionals: string[];

  /** `positionals` names what the command expects, in order. The last one can be left out if it is `[in brackets]`, and be given several times if it ends in `...`. */
  constructor(argv: string[], options: Options, positionals: readonly string[] = []) {
    let parsed;
    try {
      parsed = parseArgs({ args: joinNegativeNumbers(argv, options), options, allowPositionals: true, strict: true });
    } catch {
      throw usage(argv.some((arg) => SECRET_ARGUMENT.test(arg))
        ? 'secrets are not accepted as arguments; use the prompt or the matching --...-stdin option'
        : 'unknown option or missing option value; see mailtrix --help');
    }
    this.#values = parsed.values;
    this.#positionals = parsed.positionals;
    const missing = positionals[this.#positionals.length];
    if (missing !== undefined && !missing.startsWith('[')) throw usage(`missing argument: ${missing}`);
    if (this.#positionals.length > positionals.length && !positionals.at(-1)?.endsWith('...')) throw usage('too many arguments');
  }

  positional(index: number): string { return this.#positionals[index]!; }
  /** The ones from `index` on, possibly none. */
  rest(index: number): string[] { return this.#positionals.slice(index); }
  has(name: string): boolean { return this.#values[name] !== undefined; }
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
