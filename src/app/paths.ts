import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { ENV, KENOTEX_DEFAULT_DIR } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';

/** The home from `MAILTRIX_HOME` or the default. Creates nothing. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env[ENV.home] || join(homedir(), 'Library', 'Application Support', 'Mailtrix'));
}

/** The folder of Kenotex from `MAILTRIX_KENOTEX_DIR` or the default. Looks at nothing: reading it may raise a question of macOS. */
export function resolveKenotexDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env[ENV.kenotexDir] || join(homedir(), KENOTEX_DEFAULT_DIR));
}

/** Resolves the home from `MAILTRIX_HOME` or the default, creates it (0700) and refuses iCloud Drive with `unsafe_home`. */
export function ensureHome(env: NodeJS.ProcessEnv = process.env): string {
  return prepareHome(resolveHome(env));
}

export function prepareHome(home: string): string {
  assertSafeHome(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if ((statSync(home).mode & 0o077) !== 0) chmodSync(home, 0o700);
  return home;
}

/** The iCloud check alone, on a resolved path. `userHome` defaults to the real home directory. */
export function assertSafeHome(path: string, userHome: string = homedir()): void {
  const cloud = join(userHome, 'Library', 'Mobile Documents');
  // Both spellings of both paths: a link may lead into iCloud Drive, and the user home may be a link itself.
  for (const candidate of [resolve(path), realPath(path)]) {
    for (const root of [resolve(cloud), realPath(cloud)]) {
      // The default macOS file system ignores case.
      const a = candidate.toLowerCase();
      const b = root.toLowerCase();
      if (a === b || a.startsWith(b + sep)) {
        throw new MailtrixError('unsafe_home', 'the Mailtrix home is inside iCloud Drive; syncing a live database would corrupt it');
      }
    }
  }
}

/** Resolves links in the part of the path that exists. */
function realPath(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest.unshift(existing.slice(dirname(existing).length).replace(/^\/+/, ''));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...rest);
}
