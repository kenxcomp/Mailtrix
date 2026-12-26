import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../app/logger.ts';
import { ensureHome } from '../app/paths.ts';
import { createQueries, type Queries } from '../app/queries.ts';
import { createServices, type Services } from '../app/services.ts';
import { createKeychainStore } from '../credentials/keychain.ts';
import { createRedactor, type Redactor } from '../credentials/redactor.ts';
import { systemClock } from '../domain/clock.ts';
import { ENV } from '../domain/contracts/settings.ts';
import type { CredentialStore, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import { openDatabase } from '../storage/database.ts';
import type { Args, Options } from './args.ts';
import { readSecret } from './secret-input.ts';

/** What one command may use. Nothing is opened before the command asks for it. */
export class CommandContext {
  readonly env: NodeJS.ProcessEnv;
  readonly json: boolean;
  readonly redactor: Redactor = createRedactor();
  /** For the daemon. Other commands report on stdout and stderr themselves. */
  readonly logger: Logger = createLogger((line) => { process.stderr.write(`${line}\n`); }, this.redactor);
  readonly credentials: CredentialStore;

  constructor(env: NodeJS.ProcessEnv, json: boolean) {
    this.env = env;
    this.json = json;
    const keychain = env[ENV.keychain];
    this.credentials = this.#watched(createKeychainStore(keychain ? { keychainPath: keychain } : {}));
  }

  async withServices<T>(use: (services: Services) => T | Promise<T>): Promise<T> {
    const services = createServices({ home: ensureHome(this.env), clock: systemClock, credentials: this.credentials });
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

  /** Prints the JSON value with `--json`, otherwise the text. */
  print(value: unknown, text: string): void {
    process.stdout.write(this.json ? `${JSON.stringify(value)}\n` : text === '' ? '' : `${text}\n`);
  }
  /** The answer of a command that changed something. */
  done(text: string, id?: string): void { this.print({ ok: true, ...(id === undefined ? {} : { id }) }, text); }
  /** Advice for people. Left out with `--json`, where stderr carries nothing but an error. */
  note(text: string): void { if (!this.json) process.stderr.write(`${text}\n`); }

  /** Every secret that passes through is known to the redactor from then on. */
  #watched(store: CredentialStore): CredentialStore {
    return {
      set: (ref, secret) => { this.redactor.register(secret); return store.set(ref, secret); },
      setParts: (parts) => { for (const { secret } of parts) this.redactor.register(secret); return store.setParts(parts); },
      get: async (ref) => { const secret = await store.get(ref); this.redactor.register(secret); return secret; },
      delete: (ref) => store.delete(ref),
    };
  }
}

export interface Command {
  options?: Options;
  positionals?: readonly string[];
  /** False for commands that do not know `--json`. */
  json?: false;
  /** Returns the exit code, or nothing for 0. */
  run(context: CommandContext, args: Args): Promise<number | void> | number | void;
}
