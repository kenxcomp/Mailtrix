import type { ChatBotKind, ChatBotState, ChatContent, ChatHost, ChatType } from '../domain/contracts/chat-names.ts';
import type { FeishuAppSecret } from '../domain/contracts/chat-schemas.ts';
import type { TelegramSecret } from '../domain/contracts/oauth.ts';

export type ChatSecret = TelegramSecret | FeishuAppSecret;
/** Copies the token of an existing Telegram channel into an item of the bot's own. */
export interface ChatSecretOfChannel { channelId: string }

export interface NewChatBot {
  id: string; kind: ChatBotKind;
  /** Required, because it decides what of the mail leaves the computer. */
  content: ChatContent;
  /** At least one. The first is the one that a new conversation starts with. */
  accountIds: string[];
  userIds?: string[]; chatIds?: string[];
  /** Feishu only. `feishu.cn` if missing. */
  host?: ChatHost;
}
export interface ChatBot {
  id: string; kind: ChatBotKind; host: ChatHost | null; name: string; externalId: string; content: ChatContent;
  accountIds: string[]; userIds: string[]; chatIds: string[]; enabled: boolean;
  /** Runs, but admits nobody and only records who writes. */
  discover: boolean;
  state: ChatBotState; lastOkAt: Date | null; lastError: string | null;
}
export interface RefusedSender { userId: string; chatId: string; chatType: ChatType; count: number; lastAt: Date }

/** Bots for chats (plan 4B, section 6.1). Every method acts as `cli`. There is no tool and no chat command that reaches them. */
export interface ChatServices {
  chats: {
    /**
     * Asks the service who the bot is before anything is stored. The new bot is disabled. `conflict` for an id that exists
     * and for a bot that is set up already; `invalid_input` for a wrong id of a user or chat and for too many of them.
     */
    add(input: NewChatBot, secret: ChatSecret | ChatSecretOfChannel): Promise<void>;
    /** By id. */
    list(): ChatBot[];
    /** Each of the next three raises the revision of the bot, which ends its open confirmations as `revoked`. */
    set(id: string, change: { content?: ChatContent; accountIds?: string[] }): void;
    /** What is listed already stays as it is. */
    allow(id: string, who: { userIds?: string[]; chatIds?: string[] }): void;
    /** `not_found` if one of them is not listed. */
    revoke(id: string, who: { userIds?: string[]; chatIds?: string[] }): void;
    /** The last ones that wrote and are not allowed, newest first. */
    senders(id: string): RefusedSender[];
    /**
     * `invalid_input` for a bot without an account, a user or a chat, unless `discover` is set. Messages from before are
     * not acted on. `groups`: the listed chats that are known to be groups, where every member reads the answers.
     */
    enable(id: string, options?: { discover?: boolean }): { groups: string[] };
    disable(id: string): void;
    /** Asks the service who the bot is. With `send` it writes one fixed text into each listed chat. Works for a disabled bot too. */
    test(id: string, options?: { send?: boolean }): Promise<{ name: string; externalId: string; sentTo: string[] }>;
    /** With its conversations, confirmations and its secret. */
    remove(id: string): Promise<void>;
  };
}
