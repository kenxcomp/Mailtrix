import type { ChannelChange, ChannelSecret, NewChannel } from '../../app/services.ts';
import { validChannel, validChannelChange } from '../../app/validation.ts';
import type { ChannelContent, ChannelSeverity, OutboundChannelKind } from '../../domain/contracts/enums.ts';
import { given, usage, type Args } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { table } from '../format.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const ROUTING = { 'min-severity': text, content: text, account: { type: 'string', multiple: true }, 'all-accounts': flag } as const;

export const channelCommands: Record<string, Command> = {
  'channel add': {
    options: { id: text, kind: text, 'chat-id': text, 'topic-id': text, ...ROUTING, 'allow-local-network': flag, 'secrets-stdin': flag },
    async run(context, args) {
      const channel: NewChannel = {
        id: args.required('id'), kind: args.required('kind') as OutboundChannelKind, ...routing(args),
        ...given<Partial<NewChannel>>({ chatId: args.text('chat-id'), topicId: args.number('topic-id'), allowLocalNetwork: args.flag('allow-local-network') || undefined }),
      };
      // Before the prompts, so that nobody types a secret for nothing.
      validChannel(channel);
      const secret = await readChannelSecret(context, channel.kind, args.flag('secrets-stdin'));
      await context.withServices((services) => services.channels.add(channel, secret));
      context.done(`Added channel ${channel.id}. Check it with: mailtrix channel test ${channel.id}`, channel.id);
    },
  },
  'channel list': {
    async run(context) {
      const channels = (await context.withServices((services) => services.channels.list())).map((c) => ({
        id: c.id, kind: c.kind, enabled: c.enabled, min_severity: c.minSeverity, content: c.content, accounts: c.accountIds, host: c.settings.displayHost ?? null,
      }));
      context.print({ channels }, table([
        ['ID', 'KIND', 'ENABLED', 'MIN SEVERITY', 'CONTENT', 'ACCOUNTS', 'HOST'],
        ...channels.map((c) => [c.id, c.kind, c.enabled ? 'yes' : 'no', c.min_severity, c.content, c.accounts === null ? 'all' : c.accounts.join(', ') || 'none', c.host ?? '-']),
      ]));
    },
  },
  'channel update': {
    positionals: ['<id>'], options: ROUTING,
    async run(context, args) {
      const changes = routing(args);
      validChannelChange(changes);
      await context.withServices((services) => services.channels.update(args.positional(0), changes));
      context.done('Channel changed.');
    },
  },
  'channel test': change((services, args) => services.channels.test(args.positional(0)), ['<id>'], 'The service accepted the test message.'),
  'channel enable': change((services, args) => services.channels.setEnabled(args.positional(0), true), ['<id>'], 'Channel enabled.'),
  'channel disable': change((services, args) => services.channels.setEnabled(args.positional(0), false), ['<id>'], 'Channel disabled.'),
  'channel remove': change((services, args) => services.channels.remove(args.positional(0)), ['<id>'], 'Channel removed, with its secrets.'),
};

function routing(args: Args): ChannelChange {
  const accounts = args.list('account');
  if (accounts && args.flag('all-accounts')) throw usage('use either --account or --all-accounts');
  return given<ChannelChange>({
    minSeverity: args.text('min-severity') as ChannelSeverity | undefined, content: args.text('content') as ChannelContent | undefined,
    accountIds: args.flag('all-accounts') ? null : accounts,
  });
}

/** The service checks the values. */
async function readChannelSecret(context: CommandContext, kind: OutboundChannelKind, fromStdin: boolean): Promise<ChannelSecret> {
  const option = '--secrets-stdin';
  if (fromStdin) {
    const json = await context.secret(true, '', option);
    try { return JSON.parse(json.reveal()) as ChannelSecret; } catch { throw usage(`${option} needs one JSON object`); }
  }
  if (kind === 'telegram') return { token: (await context.secret(false, 'Bot token: ', option)).reveal() };
  const url = await context.secret(false, 'Webhook URL: ', option);
  const secret = await context.optionalSecret('Signing secret (empty for none): ', option);
  return { url: url.reveal(), ...(secret ? { secret: secret.reveal() } : {}) };
}
