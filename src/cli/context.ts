import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../app/logger.ts';
import { ensureHome, resolveKenotexDir } from '../app/paths.ts';
import { createQueries, type Queries } from '../app/queries.ts';
import { createServices, type Services } from '../app/services.ts';
import { createKeychainStore, type KeychainOptions } from '../credentials/keychain.ts';
import { createRedactor, type Redactor } from '../credentials/redactor.ts';
import { watchCredentials } from '../credentials/watched-store.ts';
import { systemClock } from '../domain/clock.ts';
import { ENV } from '../domain/contracts/settings.ts';
import type { CredentialStore, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { openDatabase } from '../storage/database.ts';
import type { Args, Options } from './args.ts';
import { askOptionalSecret, readSecret } from './secret-input.ts';

/** What one command may use. Nothing is opened before the command asks for it. */
export class CommandContext {
  readonly env: NodeJS.ProcessEnv;
  readonly json: boolean;
  readonly redactor: Redactor = createRedactor();
  /** For the daemon. Other commands report on stdout and stderr themselves. */
  readonly logger: Logger = createLogger((line) => { process.stderr.write(`${line}\n`); }, this.redactor);
  readonly keychain: KeychainOptions;
  readonly credentials: CredentialStore;

  constructor(env: NodeJS.ProcessEnv, json: boolean) {
    this.env = env;
    this.json = json;
    const keychainPath = env[ENV.keychain];
    this.keychain = keychainPath ? { keychainPath } : {};
    this.credentials = watchCredentials(createKeychainStore(this.keychain), this.redactor);
  }

  async withServices<T>(use: (services: Services) => T | Promise<T>): Promise<T> {
    const services = createServices({ home: ensureHome(this.env), clock: systemClock, credentials: this.credentials, redactor: this.redactor, kenotexDir: resolveKenotexDir(this.env) });
    try { return await use(services); } finally { services.close(); }
  }

  query<T>(use: (queries: Queries, db: DatabaseSync) => T): T {
    const db = openDatabase(ensureHome(this.env), 'readwrite');
    try { return use(createQueries(db, { clock: systemClock }), db); } finally { db.close(); }
  }

  async secret(fromStdin: boolean, prompt: string, stdinOption: string): Promise<Secret> {
    const secret = await readSecret(fromStdin, prompt, stdinOption);
    this.redactor.register(secret);
    return secret;
  }

  async optionalSecret(prompt: string, stdinOption: string): Promise<Secret | null> {
    const secret = await askOptionalSecret(prompt, stdinOption);
    if (secret) this.redactor.register(secret);
    return secret;
  }

  /** Prints the JSON value with `--json`, otherwise the text. */
  print(value: unknown, text: string): void {
    process.stdout.write(this.json ? `${JSON.stringify(value)}\n` : text === '' ? '' : `${text}\n`);
  }
  /** The answer of a command that changed something. */
  done(text: string, id?: string): void { this.print({ ok: true, ...(id === undefined ? {} : { id }) }, text); }
  /** What the user must see to go on, also with `--json`. */
  progress(text: string): void { process.stderr.write(`${text}\n`); }
  /** Advice for people. Left out with `--json`, where stderr carries nothing but an error and the progress of a login. */
  note(text: string): void { if (!this.json) process.stderr.write(`${text}\n`); }
}

export interface Command {
  options?: Options;
  positionals?: readonly string[];
  /** False for commands that do not know `--json`. */
  json?: false;
  /** Returns the exit code, or nothing for 0. */
  run(context: CommandContext, args: Args): Promise<number | void> | number | void;
}
