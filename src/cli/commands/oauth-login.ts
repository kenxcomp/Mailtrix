import type { OAuthLogin } from '../../app/login.ts';
import { usage, type Args } from '../args.ts';
import type { CommandContext } from '../context.ts';
import { openBrowser, showLogin } from '../login-prompt.ts';

/** Everything that is wrong with the options is reported before anything is asked or opened. */
export function checkLoginOptions(args: Args): void {
  if (args.flag('device-code') && args.flag('no-browser')) throw usage('use either --device-code or --no-browser');
  if (args.flag('client-secret-stdin') && args.flag('no-client-secret')) throw usage('use either --client-secret-stdin or --no-client-secret');
}

/** Runs `use` with a login on this terminal. Ctrl-C ends the login, so that its port is closed and nothing is stored. */
export async function withLogin(context: CommandContext, args: Args, accountId: string, use: (login: OAuthLogin) => Promise<void>): Promise<void> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  const signals = ['SIGINT', 'SIGTERM'] as const;
  for (const signal of signals) process.once(signal, abort);
  const open = args.flag('no-browser') ? null : openBrowser;
  try {
    await use({
      method: args.flag('device-code') ? 'device_code' : 'loopback', signal: stop.signal,
      prompt: (prompt) => showLogin(prompt, { write: (line) => context.progress(line), open }),
      clientSecret: async () => (args.flag('no-client-secret') ? null
        : context.secret(args.flag('client-secret-stdin'), `Client secret for ${accountId}: `, '--client-secret-stdin or --no-client-secret')),
      replaceClientSecret: args.flag('client-secret-stdin') || args.flag('no-client-secret'),
    });
  } finally {
    for (const signal of signals) process.off(signal, abort);
  }
}
