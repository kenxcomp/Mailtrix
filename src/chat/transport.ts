import type { ChatType } from '../domain/contracts/chat-names.ts';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import type { Span } from './styled-body.ts';

/** One piece of a message. `code` stands in fixed width, and no client makes anything in it active or takes its marks for styles. */
export type Block = { kind: 'text'; text: string; spans?: readonly Span[] } | { kind: 'code'; text: string };
/** Pieces one below the other. The service gets text and styles apart, so nobody has to escape anything. */
export type ChatMessage = readonly Block[];
export const plainMessage = (text: string): ChatMessage => [{ kind: 'text', text }];

export interface ChatFile {
  kind: 'document' | 'photo' | 'audio' | 'video' | 'voice';
  /** What the service needs to give it out. */
  id: string; messageId: string;
  /** The sender chose them, so they are data. */
  name: string | null; size: number | null;
}

/** What a service delivered, before anybody looked at who sent it. */
export interface InboundMessage {
  /** Names the message for good: the same one can arrive again. */
  key: string;
  userId: string; chatId: string; chatType: ChatType; sentAt: number;
  /** Not a bot, not a channel in the place of a person, no automatic forward. */
  isPerson: boolean;
  /** What the sender typed, without a mention of the bot at the start. Null for everything else, also for forwarded text. */
  typed: string | null;
  /** Forwarded or quoted text. Never a command, a code or a wish. */
  quoted: string | null;
  /** Not from a forwarded message. */
  files: ChatFile[];
  /** A file came with a forwarded message, or something that cannot be read here. */
  leftOut: 'forwarded_file' | 'too_long' | 'other' | null;
}

/** How one message to a chat ended. Only `sent` is a clear success. */
export type SendOutcome =
  | { kind: 'sent' }
  /** No clear answer. It may stand in the chat. */
  | { kind: 'unknown'; code: ErrorCode }
  /** Not taken. It can be tried again. */
  | { kind: 'retry'; code: ErrorCode; retryAfterMs: number | null }
  | { kind: 'rejected'; code: ErrorCode }
  /** Stopped, because the receiver may not have it any more. There was no request, or one that the service refused with the code in `refused`. */
  | { kind: 'unwanted'; refused?: ErrorCode };
/** Asked right before each request that carries a message or a file. Throws `BotChanged` if the settings changed. */
export type StillWanted = () => boolean;

export interface ChatIdentity { name: string; externalId: string }

/** Where a transport brings what it received. */
export interface ChatSink {
  /** Stores everything in one transaction, with the cursor of the service if it has one. Rejects if that was not possible. */
  store(messages: readonly InboundMessage[], cursor?: string): Promise<void>;
  /** The last cursor, if it is young enough to be sent. */
  cursor(): string | null;
  /** The service answers. */
  connected(): void;
}

/** One service (plan 4B, section 4). No error and no text of it holds a secret or an address with one. */
export interface ChatTransport {
  identify(signal: AbortSignal): Promise<ChatIdentity>;
  /** Receives until the signal aborts or something fails. Resolves for a connection that has to be made again at once. */
  run(sink: ChatSink, signal: AbortSignal): Promise<void>;
  /** `id` names the message, so that a service that knows it does not show it twice. */
  send(chatId: string, message: ChatMessage, id: string, signal: AbortSignal, isWanted: StillWanted): Promise<SendOutcome>;
  /** `message_too_large` above `maxBytes`, also while loading. */
  download(file: ChatFile, maxBytes: number, signal: AbortSignal, isWanted: StillWanted): Promise<Uint8Array>;
}
