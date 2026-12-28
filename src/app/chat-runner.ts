import type { DatabaseSync } from 'node:sqlite';
import type { ChatCheckpoint, ChatContext, OpenPorts } from '../chat/context.ts';
import { FeishuTransport } from '../chat/feishu/transport.ts';
import { BotChanged, takeIn } from '../chat/inbound.ts';
import { Lanes } from '../chat/lanes.ts';
import { deliverLines } from '../chat/outbox.ts';
import type { Slots } from '../chat/slots.ts';
import { createSpeaker } from '../chat/speaker.ts';
import { assertCurrent, guarded, isCurrent, maySpeak } from '../chat/standing.ts';
import { TelegramTransport } from '../chat/telegram/transport.ts';
import type { ChatSink, ChatTransport } from '../chat/transport.ts';
import type { Redactor } from '../credentials/redactor.ts';
import { CHAT_HOSTS, DEFAULT_CHAT_HOST, type ChatBotState } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, Logger, SocketConnector } from '../domain/ports.ts';
import { setBotState, type BotRow } from '../storage/chat-bots.ts';
import { getCursor } from '../storage/chat-inbox.ts';
import { nextLineAt } from '../storage/chat-outbox.ts';
import type { Writer } from '../storage/writer.ts';
import { backoffDelay } from '../sync/backoff.ts';
import { Bell } from './bell.ts';
import { recoverBot } from './chat-recovery.ts';
import { auditRequest, chatApi, loadChatSecret } from './chat-secrets.ts';
import { REQUEST_TIMEOUT_MS } from './feed-sessions.ts';
import type { Vitals } from './vitals.ts';

export interface RunnerContext {
  db: DatabaseSync; home: string; writer: Writer; clock: Clock; vitals: Vitals; logger: Logger; random: () => number;
  http: HttpTransport; sockets: SocketConnector; credentials: CredentialStore; redactor: Redactor;
  timings: { pollMs: number; turnMs: number; answerMs: number };
  ports: OpenPorts;
  reach: (name: ChatCheckpoint, botId: string) => Promise<void>;
  /** Of all bots together. */
  slots: Slots;
  confirming: (decide: () => Promise<{ accepted: string } | null>) => Promise<void>;
}

/** A connection that lived this long was a good one, so the next one does not wait. */
const LIVED_MS = 60_000;
/** The time of the last contact is not worth a write for each poll. */
const OK_EVERY_MS = 60_000;

/** One enabled bot under one revision of its settings: receiving, dealing with messages, and what has to be said. Another revision gets another one. */
export class ChatRunner {
  readonly bot: BotRow;
  /** The service refused the login. Another one would ask in vain until the settings change. */
  isRefused = false;
  /** Nothing of it runs any more. */
  hasEnded = false;
  readonly #deps: RunnerContext;
  readonly #end = new AbortController();
  /** Aborted when this bot has to end, or nothing new should begin at all. */
  readonly #stop: AbortSignal;
  readonly #lines = new Bell();
  readonly #tasks = new Set<Promise<void>>();
  #wake = new AbortController();
  #failures = 0;
  #state: ChatBotState | null = null;
  #okAt = -Infinity;
  #lanes: Lanes | null = null;

  constructor(deps: RunnerContext, bot: BotRow) {
    this.#deps = deps;
    this.bot = bot;
    this.#stop = AbortSignal.any([deps.vitals.stop, this.#end.signal]);
  }

  /** Resolves when nothing of this bot runs any more. */
  async run(): Promise<void> {
    const { db, writer } = this.#deps;
    try {
      await writer.runShared(() => { assertCurrent({ db, bot: this.bot }); recoverBot(db, this.bot.id, this.#now()); });
      await this.#work();
    } catch (error) {
      this.#fail(error);
    }
    this.#end.abort();
    while (this.#tasks.size > 0) await Promise.all(this.#tasks);
    this.hasEnded = true;
  }
  end(): void { this.#end.abort(); }
  /** The computer slept, so what looks open is dead. */
  wake(): void { this.#wake.abort(); this.look(); }
  /** Lines or messages can wait that nobody has rung for. */
  look(): void { this.#lines.ring(); this.#lanes?.look(); }

  #now(): number { return this.#deps.clock.now().getTime(); }
  #track(task: Promise<void>): void {
    const settled = task.catch((error: unknown) => { this.#fail(error); }).finally(() => { this.#tasks.delete(settled); });
    this.#tasks.add(settled);
  }
  /** The supervisor begins again with a new one. */
  #fail(error: unknown): void {
    const { logger, vitals } = this.#deps;
    if (!vitals.cause && !this.#stop.aborted && !(error instanceof BotChanged)) logger.log('error', 'chat.failed', { botId: this.bot.id, code: codeOf(error) });
    this.#end.abort();
  }

  async #work(): Promise<void> {
    const transport = await this.#connectable();
    if (!transport) return;
    const { db, writer, clock, vitals } = this.#deps;
    const { id, kind, name, content, accountIds, revision, createdAt } = this.bot;
    const audited = (what: 'message' | 'file', result: Parameters<typeof auditRequest>[4]) => writer.runShared(() => { auditRequest(db, 'daemon', this.bot, what, result, this.#now()); });
    const bot = { id, kind, name, content, accountIds, revision, createdAt };
    const context: ChatContext = {
      bot, home: this.#deps.home, db, plainWriter: writer, now: () => this.#now(), stop: this.#stop, showing: new Map(),
      ...guarded({ db, bot }, {
        writer, ports: this.#deps.ports,
        download: async (...about) => {
          try {
            const bytes = await transport.download(...about);
            await audited('file', { kind: 'loaded' });
            return bytes;
          } catch (error) {
            vitals.assertAlive();
            // Null if the file was not asked for before the settings changed.
            const code = error instanceof BotChanged ? error.refused : error instanceof MailtrixError ? error.code : null;
            if (code !== null) await audited('file', { kind: 'rejected', code });
            throw error;
          }
        },
      }),
      reach: (point) => this.#deps.reach(point, id),
      speaker: createSpeaker({ kind, clock, send: (...about) => transport.send(...about), audit: (outcome) => audited('message', outcome) }),
      sleep: (ms) => clock.sleep(ms, this.#stop), onLine: () => { this.#lines.ring(); },
    };
    const lanes = this.#lanes = new Lanes(context, {
      slots: this.#deps.slots, turnMs: this.#deps.timings.turnMs, confirming: this.#deps.confirming, track: (task) => { this.#track(task); }, fail: (error) => { this.#fail(error); },
      log: (event, code) => { this.#deps.logger.log('error', event, { botId: id, code }); },
    });
    this.#track(this.#say(context));
    lanes.look();
    await this.#receive(transport, this.#sink(lanes));
  }

  /** The transport, once its secret can be read. Null if this one has to end before that. */
  async #connectable(): Promise<ChatTransport | null> {
    while (!this.#stop.aborted) {
      await this.#set('starting', null);
      try {
        const secret = await loadChatSecret(this.#deps, this.bot);
        const bot = { name: this.bot.name, externalId: this.bot.externalId };
        const { http, clock, sockets, redactor, timings, logger } = this.#deps;
        const service = chatApi(this.#deps, this.bot, secret);
        if (service.kind === 'telegram') return new TelegramTransport(service.api, { bot, clock, pollMs: timings.pollMs });
        const host = this.bot.host ?? DEFAULT_CHAT_HOST;
        return new FeishuTransport(service.api, {
          http, timeoutMs: REQUEST_TIMEOUT_MS, clock, app: secret as Extract<typeof secret, { app_id: string }>, origin: CHAT_HOSTS[host], register: (value, what) => redactor.register(value, `chat:${this.bot.id}:${what}`), host, sockets, bot, answerMs: timings.answerMs,
          onDropped: (count) => { logger.log('warn', 'chat.frames_dropped', { botId: this.bot.id, count }); },
        });
      } catch (error) {
        if (!(error instanceof MailtrixError)) throw error;
        await this.#pause(error.code === 'credential_missing' ? 'credential_missing' : 'credential_unavailable', error, LIMITS.chatBackoffCapMs);
      }
    }
    return null;
  }

  /** Receives until this one has to end. Every failure has its pause, and a refused login has no end of its own. */
  async #receive(transport: ChatTransport, sink: ChatSink): Promise<void> {
    while (!this.#stop.aborted) {
      const began = this.#now();
      this.#wake = new AbortController();
      const woke = this.#wake.signal;
      let failure: MailtrixError | null = null;
      let isConnected = false;
      try {
        await transport.run({ ...sink, connected: () => { isConnected = true; sink.connected(); } }, AbortSignal.any([this.#stop, woke]));
      } catch (error) {
        this.#deps.vitals.assertAlive();
        if (error instanceof BotChanged) throw error;
        if (!(error instanceof MailtrixError) && !this.#stop.aborted && !woke.aborted) throw error;
        failure = error instanceof MailtrixError ? error : null;
      }
      if (this.#stop.aborted) return;
      if (woke.aborted) { this.#failures = 0; continue; }
      if (failure?.code === 'auth_failed') {
        await this.#set('auth_failed', failure.code);
        this.isRefused = true;
        this.#end.abort();
        return;
      }
      if (failure?.code === 'conflict') { await this.#pause('conflict', failure, LIMITS.chatConflictMs); continue; }
      const asked = failure?.retryAfterMs ?? 0;
      // A long connection is closed now and then, which says nothing. A poll has no such end.
      const isUsual = this.bot.kind === 'feishu' && isConnected && asked === 0 && (this.#failures === 0 || this.#now() - began >= LIVED_MS);
      this.#failures = isUsual ? 1 : this.#failures + 1;
      if (isUsual) continue;
      await this.#pause('backoff', failure ?? new MailtrixError('network_error'), Math.max(asked, Math.min(backoffDelay(this.#failures, this.#deps.random()), LIMITS.chatBackoffCapMs)));
    }
  }

  #sink(lanes: Lanes): ChatSink {
    const { db, writer } = this.#deps;
    const { id } = this.bot;
    return {
      store: async (messages, cursor) => {
        if (messages.length > 0) await this.#deps.reach('chat.received', id);
        try { await writer.runShared(() => { takeIn(db, id, () => assertCurrent({ db, bot: this.bot }), messages, cursor, this.#now()); }); } catch (error) {
          this.#deps.vitals.assertAlive();
          // A busy database is no word of the service.
          throw error instanceof MailtrixError && !(error instanceof BotChanged) ? new MailtrixError('timeout', 'the message could not be stored in time') : error;
        }
        if (messages.length > 0) await this.#deps.reach('chat.stored', id);
        this.#lines.ring();
        lanes.look();
      },
      cursor: () => {
        const found = getCursor(db, id);
        const age = found ? this.#now() - found.at : 0;
        return found && age <= LIMITS.chatCursorMaxAgeMs ? found.cursor : null;
      },
      connected: () => {
        const isNews = this.#state !== 'ok';
        const isLate = Math.abs(this.#now() - this.#okAt) >= OK_EVERY_MS;
        if (this.bot.kind === 'telegram') this.#failures = 0;
        if (isNews || isLate) this.#track(this.#set('ok', null));
      },
    };
  }

  /** Lines that wait, until this one ends. Nothing that is received has to be there for it. */
  async #say(context: ChatContext): Promise<void> {
    const { db, clock, vitals } = this.#deps;
    while (!this.#stop.aborted) {
      let next: number | null;
      try {
        await deliverLines(context);
        // Otherwise a line that has to stay would be looked at without a pause.
        next = maySpeak(context) ? nextLineAt(db, this.bot.id) : null;
      } catch (error) {
        vitals.assertAlive();
        if (this.#stop.aborted) return;
        // Such as a busy database.
        if (!(error instanceof MailtrixError)) throw error;
        next = this.#now() + OK_EVERY_MS;
      }
      await this.#lines.wait(clock, next === null ? null : next - this.#now(), this.#stop);
    }
  }

  /** `ms` on the clock, or until the computer has slept. */
  async #pause(state: ChatBotState, error: MailtrixError, ms: number): Promise<void> {
    if (this.#state !== state) this.#deps.logger.log('warn', 'chat.disconnected', { botId: this.bot.id, code: error.code, state });
    await this.#set(state, error.code);
    await this.#deps.clock.sleep(ms, AbortSignal.any([this.#stop, this.#wake.signal])).catch(() => {});
    if (this.#wake.signal.aborted) this.#wake = new AbortController();
  }

  async #set(state: ChatBotState, error: string | null): Promise<void> {
    const { db, writer } = this.#deps;
    this.#state = state;
    const at = this.#now();
    if (state === 'ok') this.#okAt = at;
    await writer.runShared(() => {
      // A later state may have been stored already, and another revision has its own worker.
      if (this.#state === state && isCurrent({ db, bot: this.bot })) setBotState(db, this.bot.id, state, error, state === 'ok' ? at : null);
    });
  }
}
const codeOf = (error: unknown): string => (error instanceof MailtrixError ? error.code : error instanceof Error ? error.name : 'unknown');
