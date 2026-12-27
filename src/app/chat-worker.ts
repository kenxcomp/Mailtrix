import type { SocketConnector } from '../domain/ports.ts';

/** Runs the enabled bots of a daemon (plan 4B, section 4). Each is one task with its own backoff. */
export interface ChatBots {
  /** Brings the running bots in line with the stored ones. Called at every tick of the supervisor. Takes no time itself. */
  reload(): void;
  /** The computer slept: every connection and poll starts again. */
  wake(): void;
  /** Whether this process has stored something that other loops wait for. */
  onWork: () => void;
}
export interface ChatBotDeps { sockets: SocketConnector }

export function createChatBots(_deps: ChatBotDeps): ChatBots {
  // Nothing runs yet: a bot cannot be stored before `chat add` works.
  return { reload() {}, wake() {}, onWork: () => {} };
}
