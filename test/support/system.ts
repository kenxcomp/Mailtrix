import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FileNotificationLine } from '../../src/domain/contracts/settings.ts';

export const CLI_ENTRY = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
/** Use as the `skip` option of tests that need the macOS keychain or osascript. */
export const NOT_MACOS = process.platform === 'darwin' ? false : 'macOS only';

export function tempDir(t: TestContext, prefix = 'mailtrix-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An unlocked throwaway keychain file, removed with its directory. The user's keychains and search list are never touched. */
export function tempKeychain(t: TestContext): string {
  const path = join(tempDir(t, 'mailtrix-keychain-'), 'test.keychain-db');
  execFileSync('/usr/bin/security', ['create-keychain', '-p', 'test', path]);
  execFileSync('/usr/bin/security', ['set-keychain-settings', path]);
  execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'test', path]);
  return path;
}

/**
 * An executable that appends one JSON line `{argv, stdin}` per call to `log`, then runs `target` with the
 * same input. With `script` it runs that shell text instead of the target.
 */
export function recordingWrapper(t: TestContext, target: string, script?: string): { path: string; calls: () => { argv: string[]; stdin: string }[] } {
  const dir = tempDir(t, 'mailtrix-wrap-');
  const log = join(dir, 'calls.jsonl');
  const path = join(dir, 'wrapper.mjs');
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const argv = process.argv.slice(2);
let stdin = '';
try { stdin = readFileSync(0, 'utf8'); } catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, stdin }) + '\\n');
const r = ${script === undefined ? `spawnSync(${JSON.stringify(target)}, argv, { input: stdin })` : `spawnSync('/bin/sh', ['-c', ${JSON.stringify(script)}], { input: stdin })`};
process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? '');
process.exit(r.status ?? 1);
`);
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; stdin: string }) : []),
  };
}

export interface CliEnv {
  MAILTRIX_HOME: string; MAILTRIX_KEYCHAIN: string; MAILTRIX_NOTIFIER: string; MAILTRIX_LAUNCH_AGENTS_DIR: string;
  /** Default for child processes: `Kenotex` next to the home, which no test creates. The real app is never reached. */
  MAILTRIX_KENOTEX_DIR?: string;
}

/** A complete, isolated environment for spawned processes. */
export function cliEnv(t: TestContext): Required<CliEnv> & { notifications: () => FileNotificationLine[] } {
  const dir = tempDir(t);
  const file = join(dir, 'notifications.jsonl');
  return {
    MAILTRIX_HOME: join(dir, 'home'),
    MAILTRIX_KEYCHAIN: tempKeychain(t),
    MAILTRIX_NOTIFIER: `file:${file}`,
    MAILTRIX_LAUNCH_AGENTS_DIR: join(dir, 'LaunchAgents'),
    MAILTRIX_KENOTEX_DIR: join(dir, 'Kenotex'),
    notifications: () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as FileNotificationLine) : []),
  };
}

/**
 * The variables to pass to a child process. Only PATH is inherited. HOME is the test's own directory, so a
 * bug cannot reach the user's real LaunchAgents folder, data home or login keychain.
 */
export function childEnv(env: CliEnv): Record<string, string> {
  const { MAILTRIX_HOME, MAILTRIX_KEYCHAIN, MAILTRIX_NOTIFIER, MAILTRIX_LAUNCH_AGENTS_DIR, MAILTRIX_KENOTEX_DIR = join(dirname(MAILTRIX_HOME), 'Kenotex') } = env;
  return { PATH: process.env['PATH'] ?? '', HOME: dirname(MAILTRIX_HOME), MAILTRIX_HOME, MAILTRIX_KEYCHAIN, MAILTRIX_NOTIFIER, MAILTRIX_LAUNCH_AGENTS_DIR, MAILTRIX_KENOTEX_DIR };
}

export interface CliResult { code: number | null; stdout: string; stderr: string }

export function runCli(env: CliEnv, args: string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], { env: childEnv(env), stdio: 'pipe', timeout: options.timeoutMs ?? 30_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(options.stdin ?? '');
  });
}

/** Polls until `check` returns a truthy value. */
export async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 5000, what = 'condition'): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
