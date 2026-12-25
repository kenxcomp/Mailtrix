import { spawn } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { LIMITS } from '../domain/contracts/limits.ts';
import { ENV, type FileNotificationLine } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { NotifierChannel } from '../domain/ports.ts';

/** Never changes. The text arrives as JSON on stdin, so mail is neither code nor a process argument. */
const SCRIPT = `ObjC.import('Foundation');
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const message = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const options = { withTitle: message.title };
  if (message.sound) options.soundName = 'default';
  app.displayNotification(message.body, options);
}`;

/** Channel id `macos`. `osascriptPath` defaults to /usr/bin/osascript; tests use a recording wrapper. */
export function createMacosNotifier(options: { osascriptPath?: string; timeoutMs?: number } = {}): NotifierChannel {
  const path = options.osascriptPath ?? '/usr/bin/osascript';
  const timeoutMs = options.timeoutMs ?? LIMITS.notifyTimeoutMs;
  return {
    id: 'macos',
    deliver: ({ title, body, sound }, signal) => new Promise((resolve, reject) => {
      const failed = () => new MailtrixError('protocol_error', 'the notification could not be shown');
      if (signal.aborted) { reject(failed()); return; }
      const child = spawn(path, ['-l', 'JavaScript', '-e', SCRIPT], { stdio: ['pipe', 'ignore', 'ignore'] });
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        settle();
      };
      // It may already be on the screen.
      const stop = () => { child.kill('SIGKILL'); finish(() => resolve('unknown')); };
      const timer = setTimeout(stop, timeoutMs);
      signal.addEventListener('abort', stop, { once: true });
      child.on('error', () => finish(() => reject(failed())));
      child.on('close', (code) => finish(() => (code === 0 ? resolve('sent') : reject(failed()))));
      child.stdin.on('error', () => { /* The exit code reports a child that ended early. */ });
      child.stdin.end(JSON.stringify({ title, body, sound }));
    }),
  };
}

function createFileNotifier(path: string): NotifierChannel {
  return {
    id: 'file',
    async deliver({ kind, severity, title, body, sound }) {
      const line: FileNotificationLine = { kind, severity, title, body, sound };
      await appendFile(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      return 'sent';
    },
  };
}

/** Builds the channel named by `MAILTRIX_NOTIFIER`. Channel ids are `macos`, `none` and `file`. */
export function createNotifierFromEnv(env: NodeJS.ProcessEnv): NotifierChannel {
  const value = env[ENV.notifier] || 'macos';
  if (value === 'macos') return createMacosNotifier();
  if (value === 'none') return { id: 'none', deliver: async () => 'sent' };
  const file = /^file:(.+)$/s.exec(value)?.[1];
  if (file && isAbsolute(file)) return createFileNotifier(file);
  throw new MailtrixError('invalid_input', `${ENV.notifier} must be macos, none or file:<absolute path>`);
}
