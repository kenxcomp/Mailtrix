import { notImplemented } from '../domain/errors.ts';

/** Resolves the home from `MAILTRIX_HOME` or the default, creates it (0700) and refuses iCloud Drive with `unsafe_home`. */
export function ensureHome(_env: NodeJS.ProcessEnv = process.env): string { return notImplemented('ensureHome'); }
/** The iCloud check alone, on a resolved path. `userHome` defaults to the real home directory. */
export function assertSafeHome(_path: string, _userHome?: string): void { notImplemented('assertSafeHome'); }
