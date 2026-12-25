import { notImplemented } from '../domain/errors.ts';
import type { NotifierChannel } from '../domain/ports.ts';

/** Channel id `macos`. `osascriptPath` defaults to /usr/bin/osascript; tests use a recording wrapper. */
export function createMacosNotifier(_options: { osascriptPath?: string; timeoutMs?: number } = {}): NotifierChannel {
  return notImplemented('createMacosNotifier');
}
/** Builds the channel named by `MAILTRIX_NOTIFIER`. Channel ids are `macos`, `none` and `file`. */
export function createNotifierFromEnv(_env: NodeJS.ProcessEnv): NotifierChannel { return notImplemented('createNotifierFromEnv'); }
