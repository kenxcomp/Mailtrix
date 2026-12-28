import type { DatabaseSync } from 'node:sqlite';
import type { ChatBotKind, ChatContent, ChatType } from '../domain/contracts/chat-names.ts';
import type { Writer } from '../storage/writer.ts';
import type { LlmRunner } from '../triage/runner.ts';
import type { ChatFile, ChatMessage, SendOutcome, StillWanted } from './transport.ts';

export type ChatCheckpoint = 'chat.received' | 'chat.stored' | 'chat.proposed' | 'chat.part_sent' | 'chat.shown' | 'chat.before_decision' | 'chat.decided' | 'chat.request_done' | 'chat.finished' | 'chat.reported';

/** The settings under which a worker of a bot runs. After a change of any of them another one takes its place. */
export interface RunningBot {
  id: string; kind: ChatBotKind; name: string; content: ChatContent; accountIds: readonly string[]; revision: number;
  /** Names this one among bots that had the same id before it. */
  createdAt: number;
}

/** A model as a worker has it. */
export type ChatModel = Pick<LlmRunner, 'ask' | 'hasModel'>;

/** What a chat may ask of the rest of the program beside the database. A worker has them from `guarded` in `standing.ts`. */
export interface ChatPorts {
  /** The models of an account, under its egress policy and daily limit. */
  runnerFor: (accountId: string) => ChatModel;
  /** The name of an own folder as the mail server writes it. Changes nothing there. */
  findFolder: (accountId: string, folder: string, signal: AbortSignal) => Promise<string>;
  /** Operations, or attachments to fetch, wait in the database. */
  onWork: () => void;
}
/** The same as `src/app/chat-ports.ts` makes them. `assertWanted` is asked again after each wait, before the next login or request, so nobody can take them for the ports of a worker. */
export interface OpenPorts extends Omit<ChatPorts, 'findFolder' | 'runnerFor'> {
  /** Without a look at the settings of a bot. */
  runnerFor: (accountId: string) => LlmRunner;
  findFolder: (accountId: string, folder: string, signal: AbortSignal, assertWanted: () => void) => Promise<string>;
}

/** What every part of a running bot works with. Nothing here gives a way to a login, a policy or another secret. */
export interface ChatContext {
  bot: RunningBot; home: string; db: DatabaseSync; now: () => number;
  /** For everything that a message asks for. A transaction may have waited long for its turn, so each one throws `BotChanged` first if the settings are not those of `bot` any more. */
  writer: Writer;
  /** Without that look: only to end or book what has begun already, and to decide a code, which has a check of its own. Whoever puts a line into the outbox with it asks in the same transaction whether the user may hear it. */
  plainWriter: Writer;
  /** Aborts when this worker has to end. */
  stop: AbortSignal;
  reach: (name: ChatCheckpoint) => Promise<void>;
  /** `isWanted` goes with the message to the request itself, because it can wait for its turn and for a token. */
  speaker: { say: (chat: { id: string; type: ChatType }, message: ChatMessage, id: string, signal: AbortSignal, isWanted: StillWanted) => Promise<SendOutcome> };
  /** A file of an admitted message. At most `maxBytes`, checked while it is loaded. */
  load: (file: ChatFile, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;
  ports: ChatPorts;
  /** Rejects when this worker has to end. */
  sleep: (ms: number) => Promise<void>;
  /** Lines wait in the outbox. */
  onLine: () => void;
  /** The previews that are being shown, by conversation. */
  showing: Map<number, Showing>;
}

/** `isLast`: its last part is on the way, so that the user may see it before the answer of the service is here. */
export interface Showing { isLast: boolean; done: Promise<void> }

/** One message that is being dealt with, and the account it is about (invariant I-38). */
export interface Turn {
  conversationId: number; accountId: string; inboxId: number; signal: AbortSignal;
  /** A model takes the step and had a body or summary in this turn, so what it writes can repeat one. */
  usedMail?: boolean;
}
