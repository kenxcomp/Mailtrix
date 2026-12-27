import { MailtrixError } from '../domain/errors.ts';
import { finishMessage, waitingConversations, waitingMessages, type InboxRow } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import type { ChatContext } from './context.ts';
import { codeIn, dealWith, isCancel, takeCancel, takeCode } from './conversation.ts';
import { BotChanged, type Payload } from './inbound.ts';
import type { Slots } from './slots.ts';

type Row = InboxRow<Payload>;
const BROKEN = 'This could not be done because of an error in Mailtrix. Try it in another way.';

export interface LaneDeps {
  /** Shared by all bots. */
  slots: Slots;
  turnMs: number;
  /** Runs a decision while nobody else may take its confirmation for one that was left behind. Carries out what it confirmed, beside everything here. */
  confirming: (decide: () => Promise<{ accepted: string } | null>) => Promise<void>;
  /** Keeps a task of this bot, so that its end can be waited for. */
  track: (task: Promise<void>) => void;
  /** This worker cannot go on. */
  fail: (error: unknown) => void;
  log: (event: string, code: string) => void;
}

/**
 * The messages of a conversation, one after the other, and different conversations beside each other. A code, and `/cancel`
 * while something is open, have a way of their own: they must not wait for a model (plan 4B, section 6.5).
 */
export class Lanes {
  readonly #c: ChatContext;
  readonly #deps: LaneDeps;
  /** Conversations with a running turn. */
  readonly #busy = new Set<number>();
  /** The last code of each conversation. */
  readonly #codes = new Map<number, Promise<void>>();
  readonly #taken = new Set<number>();
  /** What was no code when it came is none later: the preview that it could belong to was not there yet. */
  readonly #plain = new Set<number>();
  constructor(c: ChatContext, deps: LaneDeps) { this.#c = c; this.#deps = deps; }

  /** Begins with everything that waits. Takes no time itself. */
  look(): void {
    if (this.#c.stop.aborted) return;
    for (const conversation of waitingConversations(this.#c.db, this.#c.bot.id)) {
      for (const row of waitingMessages<Payload>(this.#c.db, conversation)) if (!this.#taken.has(row.id) && !this.#plain.has(row.id)) this.#sort(row);
      this.#next(conversation);
    }
  }

  #sort(row: Row): void {
    const reading = codeIn(this.#c, row);
    if (reading === null && !isCancel(this.#c, row)) { this.#plain.add(row.id); return; }
    this.#taken.add(row.id);
    const before = this.#codes.get(row.conversationId) ?? Promise.resolve();
    const task = before.then(() => (reading === null ? takeCancel(this.#c, row) : this.#deps.confirming(() => takeCode(this.#c, row, reading))))
      .catch((error: unknown) => this.#broken(row, error)).finally(() => { this.#taken.delete(row.id); if (this.#codes.get(row.conversationId) === task) this.#codes.delete(row.conversationId); });
    this.#codes.set(row.conversationId, task);
    this.#deps.track(task);
  }

  #next(conversation: number): void {
    if (this.#busy.has(conversation) || this.#c.stop.aborted) return;
    const row = waitingMessages<Payload>(this.#c.db, conversation).find(({ id }) => this.#plain.has(id));
    if (!row) return;
    this.#busy.add(conversation);
    this.#deps.track(this.#turn(row).finally(() => {
      this.#busy.delete(conversation);
      this.#plain.delete(row.id);
      // Everything new since then, also what is waiting behind this one.
      if (!this.#c.stop.aborted) this.look();
    }));
  }

  async #turn(row: Row): Promise<void> {
    const release = await this.#deps.slots.take(this.#c.stop).catch(() => null);
    if (!release) return;
    try { await dealWith(this.#c, row, this.#deps.turnMs); } catch (error) { await this.#broken(row, error); } finally { release(); }
  }

  /** Nobody is left without an answer, and no message is tried again for ever. Under other settings the next worker decides whether there is one. */
  async #broken({ id, conversationId }: Row, error: unknown): Promise<void> {
    const { db, stop, writer } = this.#c;
    if (stop.aborted) return;
    if (error instanceof BotChanged) { this.#deps.fail(error); return; }
    this.#deps.log('chat.message_failed', error instanceof MailtrixError ? error.code : error instanceof Error ? error.name : 'unknown');
    try {
      await writer.runShared(() => { finishMessage(db, id); queueLine(db, conversationId, BROKEN, this.#c.now()); });
      this.#c.onLine();
    } catch (again) { this.#deps.fail(again); }
  }
}
