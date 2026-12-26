import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { LIMITS } from '../domain/contracts/limits.ts';
import { KEYCHAIN_SERVICE } from '../domain/contracts/settings.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import type { CredentialStore, KeychainProbe } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';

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
const MAX_OUTPUT_BYTES = 64 * 1024;
const REF = /^[A-Za-z0-9-]{1,64}$/;

/** `security -i` limits a line and mail passwords are short, so a cap is stated instead of a silent cut. */
export function assertStorable(secret: Secret): void {
  const value = secret.reveal();
  if (value === '') throw new MailtrixError('invalid_input', 'the secret is empty');
  if (!value.isWellFormed()) throw new MailtrixError('invalid_input', 'the secret is not valid text');
  if (Buffer.byteLength(value) > LIMITS.secretMaxBytes) {
    throw new MailtrixError('credential_too_large', `the secret is longer than ${LIMITS.secretMaxBytes} bytes`);
  }
}

export function createKeychainStore(options: KeychainOptions = {}): CredentialStore {
  const keychain = options.keychainPath === undefined ? null : resolve(options.keychainPath);
  const securityPath = options.securityPath ?? '/usr/bin/security';
  const timeoutMs = options.timeoutMs ?? LIMITS.keychainTimeoutMs;

  /** `security` silently falls back to the login keychain when the file does not exist. */
  const run = (args: string[], stdin?: string): Promise<{ code: number; stdout: string }> => {
    if (keychain !== null) {
      if (!existsSync(keychain)) throw unavailable('the configured keychain file does not exist');
      if (/["\\\r\n]/.test(keychain)) throw unavailable('the configured keychain path contains an unsupported character');
    }
    return runBounded(securityPath, args, stdin ?? '', timeoutMs);
  };
  const item = (ref: string): string[] => {
    if (!REF.test(ref)) throw new MailtrixError('invalid_input', 'not a credential reference');
    return ['-s', KEYCHAIN_SERVICE, '-a', ref];
  };
  const target = keychain === null ? [] : [keychain];

  const read = async (ref: string): Promise<string> => {
    const { code, stdout } = await run(['find-generic-password', ...item(ref), '-w', ...target]);
    if (code === ITEM_NOT_FOUND) throw new MailtrixError('credential_missing', 'the keychain item is missing');
    if (code !== 0) throw unavailable('the keychain is locked or refused access');
    return stdout.replace(/\n$/, '');
  };

  return {
    async set(ref, secret) {
      assertStorable(secret);
      const encoded = Buffer.from(secret.reveal(), 'utf8').toString('base64url');
      // The command goes through stdin, so the value never appears in a process argument.
      const command = ['add-generic-password', '-U', ...item(ref), '-X', Buffer.from(encoded).toString('hex'), ...target.map((p) => `"${p}"`)];
      await run(['-i'], `${command.join(' ')}\n`);
      // `security -i` exits 0 even when a command failed. Only reading the value back proves the write.
      const stored = await read(ref).catch((error: unknown) => {
        if (error instanceof MailtrixError && error.code === 'credential_missing') throw unavailable('the keychain did not store the item');
        throw error;
      });
      if (stored !== encoded) throw unavailable('the keychain returned a different value than was stored');
    },
    async setParts() { notImplemented('credential bundles'); },
    async get(ref) {
      const encoded = await read(ref);
      const value = Buffer.from(encoded, 'base64url').toString('utf8');
      if (value === '' || Buffer.from(value).toString('base64url') !== encoded) throw unavailable('the keychain item is not readable');
      return new Secret(value);
    },
    async delete(ref) {
      const { code } = await run(['delete-generic-password', ...item(ref), ...target]);
      if (code !== 0 && code !== ITEM_NOT_FOUND) throw unavailable('the keychain is locked or refused access');
    },
  };
}

function unavailable(message: string): MailtrixError { return new MailtrixError('credential_unavailable', message); }

/** stderr is dropped on purpose: `security -i` can repeat parts of a failed command there. */
function runBounded(path: string, args: string[], stdin: string, timeoutMs: number): Promise<{ code: number; stdout: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(path, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (message: string) => { clearTimeout(timer); child.kill('SIGKILL'); child.stdout.destroy(); reject(unavailable(message)); };
    const timer = setTimeout(() => fail('the keychain did not answer in time'), timeoutMs);
    child.on('error', () => fail('the keychain tool could not be started'));
    child.stdin.on('error', () => { /* The exit code reports a child that ended early. */ });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) fail('the keychain tool answered with too much data');
      else chunks.push(chunk);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === null) reject(unavailable('the keychain tool was stopped'));
      else resolvePromise({ code, stdout: Buffer.concat(chunks).toString('utf8') });
    });
    child.stdin.end(stdin);
  });
}
