import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { KeychainProbe } from '../../src/domain/ports.ts';
import { tempDir, tempKeychain } from './system.ts';

const ITEM_COMMAND = /^(-i|(find|add|delete)-(generic|internet)-password)$/;

export interface LockableKeychain {
  path: string;
  /** Stands in for /usr/bin/security. While the keychain is locked it records item commands and refuses them. */
  securityPath: string;
  /** The arguments of every item command that was started, refused ones included. `-i` reads its commands from stdin. */
  itemCommands: () => string[][];
  /** Every call in order, item commands or not. */
  calls: () => string[][];
  lock: () => void;
  unlock: () => void;
}

/**
 * The only way for a test to get a locked keychain. The real `security` tool never sees an item command for
 * it, because on a locked keychain macOS would open a password dialog on the user's screen.
 */
export function lockableKeychain(t: TestContext): LockableKeychain {
  const path = tempKeychain(t);
  const dir = tempDir(t, 'mailtrix-lockable-');
  const [log, refuse, securityPath] = [join(dir, 'calls.jsonl'), join(dir, 'locked'), join(dir, 'security.mjs')];
  writeFileSync(securityPath, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
const item = argv.some((arg) => ${ITEM_COMMAND}.test(arg));
if (item && existsSync(${JSON.stringify(refuse)})) process.exit(36);
let input = '';
try { input = readFileSync(0); } catch {}
const r = spawnSync('/usr/bin/security', argv, { input });
process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? '');
process.exit(r.status ?? 1);
`);
  chmodSync(securityPath, 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]) : []);
  return {
    path, securityPath, calls,
    itemCommands: () => calls().filter((argv) => argv.some((arg) => ITEM_COMMAND.test(arg))),
    lock() {
      // Refuse first, so no command can reach the real tool in between.
      appendFileSync(refuse, '');
      execFileSync('/usr/bin/security', ['lock-keychain', path], { timeout: 3000 });
    },
    unlock() {
      execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'test', path], { timeout: 3000 });
      rmSync(refuse, { force: true });
    },
  };
}

export type ProbeAnswer = 'unlocked' | 'locked' | 'missing' | 'error' | 'hang';

/** A keychain preflight without a keychain. `script` answers the next calls in order, then `answer` answers. */
export class ScriptedProbe {
  answer: ProbeAnswer = 'unlocked';
  readonly script: ProbeAnswer[] = [];
  /** The keychain path of each call. */
  readonly calls: string[] = [];
  readonly probe: KeychainProbe = async (path, signal) => {
    this.calls.push(path);
    const answer = this.script.shift() ?? this.answer;
    if (answer === 'hang') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('probe stopped')), { once: true }));
    if (answer === 'error' || answer === 'missing') throw new Error('probe failed');
    return answer === 'unlocked';
  };
}
