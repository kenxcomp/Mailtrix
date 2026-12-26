import { isLocked } from '../../app/lock.ts';
import { ensureHome, resolveHome, resolveKenotexDir } from '../../app/paths.ts';
import { installedNode, installLaunchAgent, launchAgentPath, uninstallLaunchAgent } from '../../daemon/launch-agent.ts';
import { runDaemon, syncOnce } from '../../daemon/run.ts';
import { systemClock } from '../../domain/clock.ts';
import { HOME_FILES } from '../../domain/contracts/settings.ts';
import type { ErrorCode } from '../../domain/contracts/enums.ts';
import { createNotifierFromEnv } from '../../notify/channels.ts';
import { usage } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { AccountFailure } from '../exit-code.ts';

const engineDeps = (context: CommandContext) => ({
  home: ensureHome(context.env), clock: systemClock, credentials: context.credentials, notifier: createNotifierFromEnv(context.env), redactor: context.redactor,
  kenotexDir: resolveKenotexDir(context.env),
});

export const daemonCommands: Record<string, Command> = {
  sync: {
    options: { once: { type: 'boolean' } },
    async run(context, args) {
      if (!args.flag('once')) throw usage('use sync --once, or daemon run to keep syncing');
      const { accounts } = await syncOnce(engineDeps(context));
      const failed = accounts.filter((a) => !a.ok);
      const stored = accounts.reduce((sum, a) => sum + a.stored, 0);
      if (failed.length > 0) {
        if (!context.json) context.done(`Stored ${stored} new messages.`);
        throw new AccountFailure((failed[0]!.errorCode ?? 'protocol_error') as ErrorCode, failed.map((a) => `${a.accountId} failed with ${a.errorCode}`).join('; '));
      }
      context.done(`Synced ${accounts.length} accounts, stored ${stored} new messages.`);
    },
  },
  'daemon run': {
    json: false,
    async run(context) {
      const stop = new AbortController();
      // Only the first signal is handled. A second one ends the process at once.
      for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());
      await runDaemon({ ...engineDeps(context), logger: context.logger }, stop.signal);
    },
  },
  'daemon install': {
    async run(context) {
      const path = await installLaunchAgent(context.env, ensureHome(context.env));
      context.done(`Installed ${path}`);
    },
  },
  'daemon uninstall': {
    async run(context) {
      context.done((await uninstallLaunchAgent(context.env)) ? 'Uninstalled. Accounts and stored mail are kept.' : 'Nothing was installed.');
    },
  },
  'daemon status': {
    run(context) {
      const status = { running: isLocked(resolveHome(context.env), HOME_FILES.daemonLock), installed: installedNode(context.env) !== null };
      context.print(status, `${status.running ? 'Running' : 'Not running'}, ${status.installed ? `installed at ${launchAgentPath(context.env)}` : 'not installed'}.`);
    },
  },
};
