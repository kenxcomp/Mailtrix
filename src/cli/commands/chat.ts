import type { ChatBot, ChatSecret, NewChatBot } from '../../app/chat-services.ts';
import { validBot } from '../../app/chat-service.ts';
import type { ChatBotKind, ChatContent, ChatHost } from '../../domain/contracts/chat-names.ts';
import { given, usage, type Args } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { table } from '../format.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;
const list = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;
const who = (args: Args) => given<{ userIds: string[]; chatIds: string[] }>({ userIds: args.list('user'), chatIds: args.list('chat') });

/** Who reads the chats, before the user gives the token away. */
const PRIVACY: Record<ChatBotKind, string> = {
  telegram: 'Telegram can read everything that is written to and by this bot: chats with bots have no end-to-end encryption.',
  feishu: 'Feishu (ByteDance), and the administrators of your organization there, can read everything that is written to and by this bot.',
};
const PHONE = 'Whoever holds an unlocked phone of a listed user can read these answers and confirm changes. "mailtrix chat disable <id>" ends that.';
const GROUPS = (groups: string[]) => `Every member of these groups reads the answers: ${groups.join(', ')}. In a group a code needs the form: /confirm XXXXXX`;

export const chatCommands: Record<string, Command> = {
  'chat add': {
    options: { id: text, kind: text, content: text, account: list, user: list, chat: list, channel: text, host: text, 'secrets-stdin': flag },
    async run(context, args) {
      const bot: NewChatBot = {
        id: args.required('id'), kind: args.required('kind') as ChatBotKind, content: args.required('content') as ChatContent, accountIds: args.list('account') ?? [],
        ...who(args), ...given<{ host: ChatHost }>({ host: args.text('host') as ChatHost | undefined }),
      };
      const channelId = args.text('channel');
      if (channelId !== undefined && args.flag('secrets-stdin')) throw usage('use either --channel or --secrets-stdin');
      // Before the prompts, so that nobody types a secret for nothing.
      validBot(bot);
      context.note(`${PRIVACY[bot.kind]}\n${PHONE}`);
      const secret = channelId === undefined ? await readChatSecret(context, bot.kind, args.flag('secrets-stdin')) : { channelId };
      await context.withServices((services) => services.chats.add(bot, secret));
      context.done(`Added chat bot ${bot.id}. It is disabled. Check it with: mailtrix chat test ${bot.id}\nThen start it with: mailtrix chat enable ${bot.id}`, bot.id);
    },
  },
  'chat set': {
    positionals: ['<id>'], options: { content: text, account: list },
    async run(context, args) {
      await context.withServices((services) => services.chats.set(args.positional(0), given<{ content: ChatContent; accountIds: string[] }>({ content: args.text('content') as ChatContent | undefined, accountIds: args.list('account') })));
      context.done('Chat bot changed.');
    },
  },
  'chat allow': { ...change((services, args) => services.chats.allow(args.positional(0), who(args)), ['<id>'], 'Added to the list.'), options: { user: list, chat: list } },
  'chat revoke': { ...change((services, args) => services.chats.revoke(args.positional(0), who(args)), ['<id>'], 'Removed from the list.'), options: { user: list, chat: list } },
  'chat list': {
    async run(context) {
      const bots = await context.withServices((services) => services.chats.list());
      context.print({ bots: bots.map(shape) }, bots.length === 0 ? 'No chat bots.' : table([
        ['ID', 'KIND', 'NAME', 'STATE', 'CONTENT', 'ACCOUNTS', 'USERS', 'CHATS'],
        ...bots.map((bot) => [bot.id, bot.kind, bot.name, bot.enabled ? `${bot.state}${bot.discover ? ' (discover)' : ''}` : 'disabled', bot.content, bot.accountIds.join(', ') || 'none', bot.userIds.join(', ') || 'none', bot.chatIds.join(', ') || 'none']),
      ]));
    },
  },
  'chat senders': {
    positionals: ['<id>'],
    async run(context, args) {
      const senders = (await context.withServices((services) => services.chats.senders(args.positional(0))))
        .map((sender) => ({ user_id: sender.userId, chat_id: sender.chatId, chat_type: sender.chatType, count: sender.count, last_at: sender.lastAt.getTime() }));
      context.print({ senders }, senders.length === 0 ? 'Nobody was refused.' : table([
        ['USER', 'CHAT', 'TYPE', 'MESSAGES', 'LAST'], ...senders.map((sender) => [sender.user_id, sender.chat_id, sender.chat_type, sender.count, new Date(sender.last_at).toISOString()]),
      ]));
    },
  },
  'chat test': {
    positionals: ['<id>'], options: { send: flag },
    async run(context, args) {
      const { name, externalId, sentTo } = await context.withServices((services) => services.chats.test(args.positional(0), { send: args.flag('send') }));
      context.print({ ok: true, name, external_id: externalId, sent_to: sentTo }, `The service knows the bot as ${name} (${externalId}).${args.flag('send') ? ` The test message went to: ${sentTo.join(', ')}` : ''}`);
    },
  },
  'chat enable': {
    positionals: ['<id>'], options: { discover: flag },
    async run(context, args) {
      const id = args.positional(0);
      const discover = args.flag('discover');
      const { groups } = await context.withServices((services) => services.chats.enable(id, { discover }));
      if (groups.length > 0) context.note(GROUPS(groups));
      context.done(discover ? `Chat bot enabled. It answers nobody. Write to it, then see the ids with: mailtrix chat senders ${id}` : 'Chat bot enabled. The daemon starts it within a few seconds.');
    },
  },
  'chat disable': change((services, args) => services.chats.disable(args.positional(0)), ['<id>'], 'Chat bot disabled.'),
  'chat remove': change((services, args) => services.chats.remove(args.positional(0)), ['<id>'], 'Chat bot removed, with its conversations and its secret.'),
};

const shape = (bot: ChatBot) => ({
  id: bot.id, kind: bot.kind, host: bot.host, name: bot.name, external_id: bot.externalId, content: bot.content, account_ids: bot.accountIds, user_ids: bot.userIds, chat_ids: bot.chatIds,
  enabled: bot.enabled, discover: bot.discover, state: bot.state, last_ok_at: bot.lastOkAt?.getTime() ?? null, last_error: bot.lastError,
});

/** The service checks the values. */
async function readChatSecret(context: CommandContext, kind: ChatBotKind, fromStdin: boolean): Promise<ChatSecret> {
  const option = '--secrets-stdin';
  if (fromStdin) {
    const json = await context.secret(true, '', option);
    try { return JSON.parse(json.reveal()) as ChatSecret; } catch { throw usage(`${option} needs one JSON object`); }
  }
  if (kind === 'telegram') return { token: (await context.secret(false, 'Bot token: ', option)).reveal() };
  const appId = await context.secret(false, 'App ID: ', option);
  const appSecret = await context.secret(false, 'App Secret: ', option);
  return { app_id: appId.reveal(), app_secret: appSecret.reveal() };
}
