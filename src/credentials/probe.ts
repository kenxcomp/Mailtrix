import { spawn } from 'node:child_process';
import { MailtrixError } from '../domain/errors.ts';
import type { KeychainProbe } from '../domain/ports.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;
const UNLOCKED = 1;

/**
 * Never changes; the path is an argument. `security` would open a password dialog for a locked keychain, this reads
 * only the state, and the first line forbids any dialog of its own process.
 */
const SCRIPT = `ObjC.import('Security');
function run(argv) {
  if ($.SecKeychainSetUserInteractionAllowed(false) !== 0) throw new Error('interaction');
  const keychain = Ref();
  if ($.SecKeychainOpen(argv[0], keychain) !== 0) throw new Error('open');
  const status = Ref();
  if ($.SecKeychainGetStatus(keychain[0], status) !== 0) throw new Error('status');
  return 'status ' + status[0];
}`;

/** The built-in preflight. Anything but a clear answer rejects, so the caller starts no item command. */
export function createKeychainProbe(osascriptPath = '/usr/bin/osascript'): KeychainProbe {
  return async (keychainPath, signal) => {
    const { code, stdout } = await runTool(osascriptPath, ['-l', 'JavaScript', '-e', SCRIPT, keychainPath], '', signal);
    const status = /^status (\d+)\s*$/.exec(stdout)?.[1];
    if (code !== 0 || status === undefined) throw unavailable('the state of the keychain cannot be read');
    return (Number(status) & UNLOCKED) !== 0;
  };
}

export function unavailable(message: string): MailtrixError { return new MailtrixError('credential_unavailable', message); }

/** Runs `work` with a signal that ends it after `ms`. Rejects then even if `work` ignores the signal. */
export async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(unavailable('the keychain did not answer in time')); limit.abort(); }, ms);
  });
  try {
    return await Promise.race([work(limit.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** stderr is dropped on purpose: `security -i` can repeat parts of a failed command there. */
export function runTool(path: string, args: string[], stdin: string, signal: AbortSignal): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(unavailable('the keychain tool was stopped')); return; }
    const child = spawn(path, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (message: string) => { signal.removeEventListener('abort', stop); child.kill('SIGKILL'); child.stdout.destroy(); reject(unavailable(message)); };
    const stop = () => fail('the keychain did not answer in time');
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => fail('the keychain tool could not be started'));
    child.stdin.on('error', () => { /* The exit code reports a child that ended early. */ });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) fail('the keychain tool answered with too much data');
      else chunks.push(chunk);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (code === null) reject(unavailable('the keychain tool was stopped'));
      else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') });
    });
    child.stdin.end(stdin);
  });
}
