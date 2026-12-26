import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { LIMITS } from '../domain/contracts/limits.ts';
import { KEYCHAIN_SERVICE } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { CredentialStore, KeychainProbe } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import { createKeychainProbe, runTool, unavailable, within } from './probe.ts';

export interface KeychainOptions {
  /** Defaults to the user's default keychain. When set, the file must exist before every call. */
  keychainPath?: string;
  /** Defaults to /usr/bin/security. Tests use a recording wrapper. */
  securityPath?: string;
  /** Defaults to /usr/bin/osascript, which runs the built-in preflight. */
  osascriptPath?: string;
  /** Replaces the built-in preflight. */
  probe?: KeychainProbe;
  /** For each start of a tool, the preflight included. */
  timeoutMs?: number;
}

const ITEM_NOT_FOUND = 44;
const REF = /^[A-Za-z0-9-]{1,64}$/;
/** `security -i` reads the path inside double quotes. */
const UNQUOTABLE = /["\\\r\n]/;

/** `security -i` limits a line and mail passwords are short, so a cap is stated instead of a silent cut. */
export function assertStorable(secret: Secret, maxBytes: number = LIMITS.secretMaxBytes): void {
  const value = secret.reveal();
  if (value === '') throw new MailtrixError('invalid_input', 'the secret is empty');
  if (!value.isWellFormed()) throw new MailtrixError('invalid_input', 'the secret is not valid text');
  if (Buffer.byteLength(value) > maxBytes) {
    throw new MailtrixError('credential_too_large', `the secret is longer than ${maxBytes} bytes`);
  }
}

/** The keychain file that every item command names, checked by the preflight. */
interface Preflight {
  path(): Promise<string>;
  /** Whether the keychain is known to be unlocked. Rejects when that cannot be told. */
  unlocked(path: string): Promise<boolean>;
}

function createPreflight(options: KeychainOptions): Preflight {
  const configured = options.keychainPath === undefined ? null : resolve(options.keychainPath);
  const securityPath = options.securityPath ?? '/usr/bin/security';
  const timeoutMs = options.timeoutMs ?? LIMITS.keychainTimeoutMs;
  const probe = options.probe ?? createKeychainProbe(options.osascriptPath);
  return {
    async path() {
      const path = configured ?? defaultKeychain(await within(timeoutMs, (signal) => runTool(securityPath, ['default-keychain'], '', signal)));
      // `security` silently falls back to the login keychain when the file does not exist.
      if (!existsSync(path)) throw unavailable(configured === null ? 'the default keychain file does not exist' : 'the configured keychain file does not exist');
      if (UNQUOTABLE.test(path)) throw unavailable('the keychain path contains an unsupported character');
      return path;
    },
    async unlocked(path) {
      try {
        return (await within(timeoutMs, (signal) => probe(path, signal))) === true;
      } catch (error) {
        throw error instanceof MailtrixError ? error : unavailable('the state of the keychain cannot be read');
      }
    },
  };
}

/** One quoted path on its own line. */
function defaultKeychain({ code, stdout }: { code: number; stdout: string }): string {
  const path = /^\s*"(.+)"\s*$/.exec(stdout)?.[1];
  if (code !== 0 || path === undefined || !isAbsolute(path)) throw unavailable('there is no default keychain');
  return path;
}

/** For `doctor`: whether items could be read now, without reading one. */
export async function keychainState(options: KeychainOptions = {}): Promise<'unlocked' | 'locked'> {
  const preflight = createPreflight(options);
  return (await preflight.unlocked(await preflight.path())) ? 'unlocked' : 'locked';
}

export function createKeychainStore(options: KeychainOptions = {}): CredentialStore {
  const securityPath = options.securityPath ?? '/usr/bin/security';
  const timeoutMs = options.timeoutMs ?? LIMITS.keychainTimeoutMs;
  const preflight = createPreflight(options);

  /**
   * The only place that starts an item command. On a keychain that is not known to be unlocked `security` would open a
   * password dialog, so every start has its own preflight.
   */
  const runItemCommand = async (command: (keychain: string) => { args: string[]; stdin?: string }): Promise<{ code: number; stdout: string }> => {
    const keychain = await preflight.path();
    if (!(await preflight.unlocked(keychain))) throw unavailable('the keychain is locked');
    const { args, stdin = '' } = command(keychain);
    return within(timeoutMs, (signal) => runTool(securityPath, args, stdin, signal));
  };

  const read = async (ref: string): Promise<string> => {
    const { code, stdout } = await runItemCommand((keychain) => ({ args: ['find-generic-password', ...item(ref), '-w', keychain] }));
    if (code === ITEM_NOT_FOUND) throw new MailtrixError('credential_missing', 'the keychain item is missing');
    if (code !== 0) throw unavailable('the keychain is locked or refused access');
    return stdout.replace(/\n$/, '');
  };
  // The commands go through stdin, so no value ever appears in a process argument.
  const write = (values: readonly { ref: string; encoded: string }[]) => runItemCommand((keychain) => ({
    args: ['-i'], stdin: values.map(({ ref, encoded }) => `add-generic-password -U ${item(ref).join(' ')} -X ${Buffer.from(encoded).toString('hex')} "${keychain}"\n`).join(''),
  }));

  return {
    async set(ref, secret) {
      assertStorable(secret);
      const encoded = encode(secret);
      await write([{ ref, encoded }]);
      // `security -i` exits 0 even when a command failed. Only reading the value back proves the write.
      const stored = await read(ref).catch((error: unknown) => {
        if (error instanceof MailtrixError && error.code === 'credential_missing') throw unavailable('the keychain did not store the item');
        throw error;
      });
      if (stored !== encoded) throw unavailable('the keychain returned a different value than was stored');
    },
    /** The caller reads the whole bundle back, which proves every part at once. */
    async setParts(parts) {
      for (const { secret } of parts) assertStorable(secret);
      await write(parts.map(({ ref, secret }) => ({ ref, encoded: encode(secret) })));
    },
    async get(ref) {
      const encoded = await read(ref);
      const value = Buffer.from(encoded, 'base64url').toString('utf8');
      if (value === '' || Buffer.from(value).toString('base64url') !== encoded) throw unavailable('the keychain item is not readable');
      return new Secret(value);
    },
    async delete(ref) {
      const { code } = await runItemCommand((keychain) => ({ args: ['delete-generic-password', ...item(ref), keychain] }));
      if (code !== 0 && code !== ITEM_NOT_FOUND) throw unavailable('the keychain is locked or refused access');
    },
  };
}

function item(ref: string): string[] {
  if (!REF.test(ref)) throw new MailtrixError('invalid_input', 'not a credential reference');
  return ['-s', KEYCHAIN_SERVICE, '-a', ref];
}

function encode(secret: Secret): string { return Buffer.from(secret.reveal(), 'utf8').toString('base64url'); }
