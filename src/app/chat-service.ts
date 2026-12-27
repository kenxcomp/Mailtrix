import { CHAT_BOT_KINDS, CHAT_CONTENTS, CHAT_EXTERNAL_IDS, CHAT_HOSTS, CHAT_TEXT, DEFAULT_CHAT_HOST, type ChatAllowedKind, type ChatBotKind, type ChatHost } from '../domain/contracts/chat-names.ts';
import { chatBotIdSchema, chatSecretSchemas } from '../domain/contracts/chat-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { sendAudited } from '../chat/speaker.ts';
import { assertCurrent } from '../chat/standing.ts';
import { plainMessage, type ChatIdentity } from '../chat/transport.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit, type AuditDetail } from '../storage/audit.ts';
import { getChannel } from '../storage/channel-store.ts';
import { addAllowed, deleteBot, disableBot, enableBot, getBot, groupsOf, hasIdentity, insertBot, listBots, removeAllowed, setBotAccounts, setBotContent, type BotRow } from '../storage/chat-bots.ts';
import { endConfirmation, rejectUndecided, revokedConfirmations, unfinishedConfirmations, openConfirmationsOf } from '../storage/chat-confirmations.ts';
import { logDenied, refusedSenders } from '../storage/chat-senders.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { immediateBlocking, immediateWithRetry } from '../storage/transaction.ts';
import { loadChannelSecret } from './channel-loader.ts';
import { auditRequest, chatApi, identityOf, loadChatSecret, registerChatSecret, type ChatApi } from './chat-secrets.ts';
import type { ChatBot, ChatSecret, ChatSecretOfChannel, ChatServices, NewChatBot } from './chat-services.ts';
import { required, type ServiceContext } from './service-context.ts';
import { check, oneOf } from './validation.ts';

type Who = { userIds?: string[]; chatIds?: string[] };

export function chatService(context: ServiceContext): ChatServices['chats'] {
  const { db, lifecycle, redactor, now } = context;
  const bot = (id: string): BotRow => required(getBot(db, id), 'chat bot');
  const accountsExist = (ids: readonly string[]) => { for (const id of ids) required(getAccount(db, id), 'account'); };
  const audit = (event: 'chat.added' | 'chat.changed' | 'chat.removed', detail: AuditDetail) => writeAudit(db, { at: now(), actor: 'cli', event, detail });
  /** One change of a bot. The code of every preview that was made under the old settings is void from this moment. */
  const change = (id: string, make: (current: BotRow) => AuditDetail | null): BotRow => immediateBlocking(db, () => {
    const detail = make(bot(id));
    if (detail !== null) {
      audit('chat.changed', { bot: id, ...detail });
      for (const confirmation of revokedConfirmations(db)) if (confirmation.botId === id) endConfirmation(db, confirmation, 'revoked', now());
    }
    return bot(id);
  });
  const each = (who: { users: string[]; chats: string[] }, use: (kind: ChatAllowedKind, id: string) => void) => { for (const id of who.users) use('user', id); for (const id of who.chats) use('chat', id); };

  return {
    async add(input, secret) {
      const made = validBot(input);
      const refuse = (identity: string) => {
        if (getBot(db, made.id)) throw new MailtrixError('conflict', 'a chat bot with this id already exists');
        if (hasIdentity(db, identity)) throw new MailtrixError('conflict', 'this bot is set up already');
        check(listBots(db).length < LIMITS.chatBotsMax, `at most ${LIMITS.chatBotsMax} chat bots are possible`);
        accountsExist(made.accountIds);
      };
      const checked = await secretOf(context, made.kind, secret);
      registerChatSecret(redactor, made.id, checked);
      const identity = identityOf(checked);
      refuse(identity);
      const { name, externalId } = await identify(chatApi(context, made, checked), new AbortController().signal);
      await lifecycle.exclusive((steps) => steps.storeBundle('channel', checked, (ref) => {
        refuse(identity);
        insertBot(db, { id: made.id, kind: made.kind, host: made.host, content: made.content, name: name.slice(0, 200), externalId, credentialRef: ref, identitySha256: identity }, now());
        setBotAccounts(db, made.id, made.accountIds);
        each(made, (kind, id) => addAllowed(db, made.id, kind, id));
        audit('chat.added', { bot: made.id, kind: made.kind, content: made.content, accounts: made.accountIds.length, users: made.users.length, chats: made.chats.length });
        writeAudit(db, { at: now(), actor: 'cli', event: 'credential.stored', detail: { ref, kind: 'channel' } });
      }));
    },
    list: () => listBots(db).map(shown),
    set(id, { content, accountIds }) {
      check(content !== undefined || accountIds !== undefined, 'nothing to change was given');
      if (content !== undefined) oneOf(CHAT_CONTENTS, content, 'the content');
      const accounts = accountIds === undefined ? undefined : validAccounts(accountIds);
      change(id, (current) => {
        accountsExist(accounts ?? []);
        const isContentNew = content !== undefined && content !== current.content;
        const areAccountsNew = accounts !== undefined && JSON.stringify(accounts) !== JSON.stringify(current.accountIds);
        if (isContentNew) setBotContent(db, id, content);
        if (areAccountsNew) setBotAccounts(db, id, accounts);
        return isContentNew || areAccountsNew ? { ...(isContentNew ? { content } : {}), ...(areAccountsNew ? { accounts: accounts.length } : {}) } : null;
      });
    },
    allow(id, who) {
      change(id, (current) => {
        const { users, chats } = validWho(current.kind, who);
        const added = { users: users.filter((one) => !current.userIds.includes(one)), chats: chats.filter((one) => !current.chatIds.includes(one)) };
        checkRoom(current.userIds.length + added.users.length, current.chatIds.length + added.chats.length);
        each(added, (kind, one) => addAllowed(db, id, kind, one));
        return added.users.length + added.chats.length === 0 ? null : { allowed_users: added.users.length, allowed_chats: added.chats.length };
      });
    },
    revoke(id, who) {
      change(id, (current) => {
        const listed = validWho(current.kind, who);
        if (listed.users.some((one) => !current.userIds.includes(one)) || listed.chats.some((one) => !current.chatIds.includes(one))) throw new MailtrixError('not_found', 'one of them is not listed, so nothing was changed');
        each(listed, (kind, one) => removeAllowed(db, id, kind, one));
        return { revoked_users: listed.users.length, revoked_chats: listed.chats.length };
      });
    },
    senders: (id) => { bot(id); return refusedSenders(db, id).map(({ lastAt, ...sender }) => ({ ...sender, lastAt: new Date(lastAt) })); },
    enable(id, { discover = false } = {}) {
      const enabled = change(id, (current) => {
        if (!discover) check(current.accountIds.length > 0 && current.userIds.length > 0 && current.chatIds.length > 0, 'the bot needs at least one account, one user and one chat; "chat enable <id> --discover" and "chat senders <id>" find the ids');
        if (current.enabled && current.discover === discover) return null;
        enableBot(db, id, discover, now());
        return { enabled: true, discover };
      });
      return { groups: groupsOf(db, enabled) };
    },
    disable(id) {
      change(id, (current) => {
        if (!current.enabled) return null;
        disableBot(db, id);
        return { enabled: false };
      });
    },
    async test(id, { send = false } = {}) {
      const seen = bot(id);
      const service = chatApi(context, seen, await loadChatSecret(context, seen));
      const { signal } = new AbortController();
      const found = await identify(service, signal);
      if (service.kind === 'telegram' && await service.api.hasWebhook(signal)) throw new MailtrixError('conflict', 'another program gets the messages of this bot over a webhook; remove it there first');
      if (send) check(seen.chatIds.length > 0, 'the bot has no chat in its list');
      const sentTo: string[] = [];
      for (const chatId of send ? seen.chatIds : []) {
        const message = plainMessage(CHAT_TEXT.test);
        const isWanted = () => { assertCurrent({ db, bot: seen }); return true; };
        const outcome = await sendAudited(
          () => (service.kind === 'telegram' ? service.api.send(chatId, message, signal, isWanted) : service.api.send(chatId, message, crypto.randomUUID(), signal, isWanted)),
          (made) => immediateWithRetry(db, () => auditRequest(db, 'cli', seen, 'message', made, now())),
        );
        if (outcome.kind === 'sent') sentTo.push(chatId);
      }
      if (send && sentTo.length === 0) throw new MailtrixError('channel_rejected', 'the service took no message; the bot has to be a member of the chat, and with Telegram the user has to write first');
      return { ...found, sentTo };
    },
    async remove(id) {
      const seen = bot(id);
      await lifecycle.exclusive((steps) => steps.release(() => {
        const current = bot(id);
        if (current.credentialRef !== seen.credentialRef) throw new MailtrixError('conflict', 'the chat bot changed while it was being removed');
        for (const confirmation of openConfirmationsOf(db, id)) endConfirmation(db, confirmation, 'revoked', now());
        // What was confirmed but has not begun: nobody could find these requests a minute from now.
        for (const confirmation of unfinishedConfirmations(db)) if (confirmation.botId === id) rejectUndecided(db, confirmation, 'revoked', now());
        logDenied(db, id, now());
        deleteBot(db, id);
        setRefState(db, current.credentialRef, 'deleting', now());
        audit('chat.removed', { bot: id });
      }));
    },
  };
}

const identify = (service: ChatApi, signal: AbortSignal): Promise<ChatIdentity> => (service.kind === 'telegram' ? service.api.getMe(signal) : service.api.getBot(signal));

function shown({ credentialRef: _ref, enabledAt: _at, revision: _revision, createdAt: _created, lastOkAt, ...bot }: BotRow): ChatBot {
  return { ...bot, lastOkAt: lastOkAt === null ? null : new Date(lastOkAt) };
}

interface ValidBot { id: string; kind: ChatBotKind; host: ChatHost | null; content: NewChatBot['content']; accountIds: string[]; users: string[]; chats: string[] }
/** Also for the CLI, before it asks for a secret. */
export function validBot(input: NewChatBot): ValidBot {
  check(chatBotIdSchema.safeParse(input.id).success, 'the id must have 1 to 64 characters from a-z, 0-9 and -');
  const kind = oneOf(CHAT_BOT_KINDS, input.kind, 'the kind');
  check(kind === 'feishu' || input.host === undefined, 'a host is only possible for feishu');
  const { users, chats } = input.userIds?.length || input.chatIds?.length ? validWho(kind, input) : { users: [], chats: [] };
  checkRoom(users.length, chats.length);
  return {
    id: input.id, kind, host: kind === 'feishu' ? oneOf(Object.keys(CHAT_HOSTS) as ChatHost[], input.host ?? DEFAULT_CHAT_HOST, 'the host') : null,
    content: oneOf(CHAT_CONTENTS, input.content, 'the content'), accountIds: validAccounts(input.accountIds), users, chats,
  };
}
function validAccounts(ids: readonly string[]): string[] {
  check(ids.length > 0, 'at least one account is required');
  return [...new Set(ids)];
}
function validWho(kind: ChatBotKind, { userIds = [], chatIds = [] }: Who): { users: string[]; chats: string[] } {
  check(userIds.length + chatIds.length > 0, 'at least one user or chat is required');
  check(userIds.every((id) => CHAT_EXTERNAL_IDS[kind].user.test(id)), kind === 'telegram' ? 'the id of a user is a positive number' : 'the id of a user begins with ou_');
  check(chatIds.every((id) => CHAT_EXTERNAL_IDS[kind].chat.test(id)), kind === 'telegram' ? 'the id of a chat is a number, and that of a group a negative one' : 'the id of a chat begins with oc_');
  return { users: [...new Set(userIds)], chats: [...new Set(chatIds)] };
}
function checkRoom(users: number, chats: number): void {
  check(users <= LIMITS.chatAllowedMax && chats <= LIMITS.chatAllowedMax, `a bot can have at most ${LIMITS.chatAllowedMax} users and ${LIMITS.chatAllowedMax} chats`);
}

async function secretOf(context: ServiceContext, kind: ChatBotKind, given: ChatSecret | ChatSecretOfChannel): Promise<ChatSecret> {
  if (typeof given === 'object' && given !== null && 'channelId' in given) {
    check(kind === 'telegram', 'only the token of a Telegram channel can be copied');
    const channel = required(getChannel(context.db, given.channelId), 'channel');
    check(channel.kind === 'telegram', 'only the token of a Telegram channel can be copied');
    const { value } = await loadChannelSecret(context, channel);
    return chatSecretSchemas.telegram.parse(value);
  }
  const parsed = chatSecretSchemas[kind].safeParse(given);
  check(parsed.success, kind === 'telegram' ? 'the bot token is not valid' : 'the app id or the app secret is not valid');
  return parsed.data;
}
