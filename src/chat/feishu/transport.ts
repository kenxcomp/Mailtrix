import type { ChatHost } from '../../domain/contracts/chat-names.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { SocketConnector } from '../../domain/ports.ts';
import type { ChatFile, ChatIdentity, ChatMessage, ChatSink, ChatTransport, SendOutcome, StillWanted } from '../transport.ts';
import type { FeishuApi } from './api.ts';
import { serveConnection } from './connection.ts';
import { askEndpoint } from './endpoint.ts';
import type { FeishuDeps } from './token.ts';

export interface FeishuTransportDeps extends FeishuDeps {
  host: ChatHost; sockets: SocketConnector; bot: ChatIdentity; answerMs: number;
  /** Frames that could not be used. */
  onDropped: (count: number) => void;
}

export class FeishuTransport implements ChatTransport {
  readonly #api: FeishuApi;
  readonly #deps: FeishuTransportDeps;
  constructor(api: FeishuApi, deps: FeishuTransportDeps) { this.#api = api; this.#deps = deps; }

  identify(signal: AbortSignal): Promise<ChatIdentity> { return this.#api.getBot(signal); }

  /** One connection. Each needs an address of its own. */
  async run(sink: ChatSink, signal: AbortSignal): Promise<void> {
    const { sockets, clock, app, bot, answerMs, timeoutMs, onDropped } = this.#deps;
    const { url, service, pingMs } = await askEndpoint(this.#deps, signal);
    // The signal of the handshake would also end the connection, so its time limit is taken away afterwards.
    const slow = new AbortController();
    const timer = setTimeout(() => slow.abort(), timeoutMs);
    const socket = await sockets({ url: url.reveal(), maxMessageBytes: LIMITS.chatFrameMaxBytes }, AbortSignal.any([signal, slow.signal])).finally(() => clearTimeout(timer));
    sink.connected();
    const dropped = await serveConnection(socket, { service, pingMs }, { clock, appId: app.app_id, botId: bot.externalId, answerMs }, sink, signal);
    if (dropped > 0) onDropped(dropped);
  }

  send(chatId: string, message: ChatMessage, id: string, signal: AbortSignal, isWanted: StillWanted): Promise<SendOutcome> { return this.#api.send(chatId, message, id, signal, isWanted); }
  download(file: ChatFile, maxBytes: number, signal: AbortSignal, isWanted: StillWanted): Promise<Uint8Array> { return this.#api.download(file, maxBytes, signal, isWanted); }
}
