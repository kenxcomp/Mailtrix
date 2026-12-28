import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ApprovingContext } from '../../src/app/action-ports.ts';
import { createTokenSource } from '../../src/app/token-source.ts';
import { silentLogger } from '../../src/app/logger.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import type { ChatContent, ChatType, ConfirmationKind } from '../../src/domain/contracts/chat-names.ts';
import type { ErrorCode } from '../../src/domain/contracts/enums.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import { GmailPacers } from '../../src/providers/gmail/pacing.ts';
import { acceptConfirmation, getConfirmation, insertConfirmation, showConfirmation, type Confirmation } from '../../src/storage/chat-confirmations.ts';
import { immediate } from '../../src/storage/transaction.ts';
import type { ChatCheckpoint, ChatContext } from '../../src/chat/context.ts';
import type { ChatMessage, SendOutcome } from '../../src/chat/transport.ts';
import { getBot } from '../../src/storage/chat-bots.ts';
import { guarded } from '../../src/chat/standing.ts';
import { Writer } from '../../src/storage/writer.ts';
import { recoverBot } from '../../src/app/chat-recovery.ts';
import { carryOutConfirmed } from '../../src/app/confirmed.ts';
import { codeIn, dealWith, isCancel, takeCancel, takeCode } from '../../src/chat/conversation.ts';
import type { Payload } from '../../src/chat/inbound.ts';
import { Lanes } from '../../src/chat/lanes.ts';
import { deliverLines } from '../../src/chat/outbox.ts';
import { Slots } from '../../src/chat/slots.ts';
import type { ChatFile } from '../../src/chat/transport.ts';
import { CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { insertInbox, waitingMessages } from '../../src/storage/chat-inbox.ts';
import type { Question } from '../../src/triage/ports.ts';
import type { LlmRunner } from '../../src/triage/runner.ts';
import type { FakeClock } from '../support/fakes.ts';
import { askFake, type FakeModel } from './hub-support.ts';
import type { testHome } from './support.ts';

export interface BotSeed { id?: string; kind?: 'telegram' | 'feishu'; content?: ChatContent; accounts?: string[]; users?: string[]; chats?: string[]; enabled?: boolean; at?: number; /** Another one for a bot that is set up again. */ createdAt?: number }
export const hasCode = (code: ErrorCode) => (error: unknown): boolean => error instanceof MailtrixError && error.code === code;
export const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A bot in the database, without a server and without a secret. */
export function seedBot(db: DatabaseSync, { id = 'bot', kind = 'telegram', content = 'full', accounts = ['a'], users = ['7001'], chats = ['7001'], enabled = true, at = 0, createdAt = 0 }: BotSeed = {}): string {
  const ref = randomUUID();
  db.prepare("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES (?, 'channel', 'active', 0)").run(ref);
  db.prepare('INSERT INTO chat_bots (id, kind, host, credential_ref, identity_sha256, bot_name, bot_external_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, kind, kind === 'telegram' ? null : 'feishu.cn', ref, sha(`${kind}:${id}`), 'fixture_bot', kind === 'telegram' ? '555' : 'ou_bot', content, createdAt);
  for (const [position, account] of accounts.entries()) db.prepare('INSERT INTO chat_bot_accounts (bot_id, account_id, position) VALUES (?, ?, ?)').run(id, account, position);
  for (const user of users) db.prepare("INSERT INTO chat_allowed (bot_id, kind, external_id) VALUES (?, 'user', ?)").run(id, user);
  for (const chat of chats) db.prepare("INSERT INTO chat_allowed (bot_id, kind, external_id) VALUES (?, 'chat', ?)").run(id, chat);
  if (enabled) db.prepare('UPDATE chat_bots SET enabled = 1, enabled_at = ? WHERE id = ?').run(at, id);
  return id;
}

export function seedConversation(db: DatabaseSync, { bot = 'bot', chat = '7001', user = '7001', type = 'private' as ChatType, account = 'a' } = {}): number {
  return Number(db.prepare('INSERT INTO chat_conversations (bot_id, chat_id, user_id, chat_type, account_id, created_at) VALUES (?, ?, ?, ?, ?, 0)').run(bot, chat, user, type, account).lastInsertRowid);
}

let key = 0;
/** A message that was let in and is being dealt with. */
export function seedInbox(db: DatabaseSync, conversation: number, at: number): number {
  key += 1;
  const { bot_id } = db.prepare('SELECT bot_id FROM chat_conversations WHERE id = ?').get(conversation)!;
  return Number(db.prepare("INSERT INTO chat_inbox (bot_id, external_key, conversation_id, sent_at, received_at, payload_json, state) VALUES (?, ?, ?, ?, ?, '{}', 'running')").run(bot_id!, `k${key}`, conversation, at, at).lastInsertRowid);
}

export interface ConfirmationSeed { conversation: number; requests?: string[]; kind?: ConfirmationKind; account?: string | null; state?: 'preparing' | 'waiting' | 'accepted'; now: number; content?: string; sha256?: string }
/** One that has come as far as `state`. */
export function seedConfirmation(db: DatabaseSync, { conversation, requests = [], kind = requests.length > 1 ? 'batch' : 'request', account = kind === 'instructions' ? null : 'a', state = 'waiting', now, content = '{}', sha256 = sha(randomUUID()) }: ConfirmationSeed): Confirmation {
  return immediate(db, () => {
    const { revision } = db.prepare('SELECT b.revision FROM chat_bots b JOIN chat_conversations c ON c.bot_id = b.id WHERE c.id = ?').get(conversation)!;
    const made = insertConfirmation(db, { id: randomUUID(), conversationId: conversation, accountId: account, botRevision: Number(revision), kind, contentJson: content, sha256, previewSha256: sha('preview'), draftId: null, draftRevision: null, requestIds: requests }, now);
    if (state !== 'preparing') showConfirmation(db, made, 1, now);
    if (state === 'accepted') acceptConfirmation(db, made, seedInbox(db, conversation, now), now);
    return getConfirmation(db, made.id)!;
  });
}

/** What the daemon gives to the one who carries out confirmed work. */
export function approving(f: Pick<ReturnType<typeof testHome>, 'home' | 'db' | 'clock' | 'credentials' | 'net'>, checkpoint: ApprovingContext['checkpoint'] = async () => {}): ApprovingContext {
  const { home, db, clock, credentials } = f;
  const redactor = createRedactor();
  const http = f.net.transport;
  return {
    home, db, clock, credentials, http, redactor, timings: {}, now: () => clock.now().getTime(), kenotexDir: null, pacers: new GmailPacers(clock), checkpoint,
    tokens: createTokenSource({ home, db, clock, credentials, http, redactor, logger: silentLogger, actor: 'daemon' }),
  };
}

/** The text of a message as a service would show it. */
export const shown = (message: ChatMessage): string => message.map(({ text }) => text).join('\n');
/** What the policy of the accounts allows. A function is asked again for each question. */
export type Egress = 'full' | 'metadata' | (() => 'full' | 'metadata');
/** A running bot without a transport. `said` holds what it wrote; `answer` decides how each message ends. */
export function chatContext(f: { home: string; db: DatabaseSync; clock: FakeClock }, { bot = 'bot', reach = async () => {}, model = null, egress = 'full' }: { bot?: string; reach?: (name: ChatCheckpoint) => Promise<void>; /** No model if missing. */ model?: FakeModel | null; egress?: Egress } = {}) {
  const said: { text: string; id: string; message: ChatMessage }[] = [];
  const state = { answer: async (_text: string): Promise<SendOutcome> => ({ kind: 'sent' }), lines: 0, work: 0, folder: async (name: string): Promise<string> => name, files: new Map<string, Uint8Array>() };
  const stop = new AbortController();
  const { id, kind, name, content, accountIds, revision, createdAt } = getBot(f.db, bot)!;
  const running = { id, kind, name, content, accountIds, revision, createdAt };
  const plainWriter = new Writer(f.db, () => {});
  const context: ChatContext = {
    bot: running, home: f.home, db: f.db, plainWriter, now: () => f.clock.now().getTime(), stop: stop.signal, reach,
    speaker: { async say(_chat, message, messageId, _signal, isWanted) { if (!isWanted()) return { kind: 'unwanted' }; const outcome = await state.answer(shown(message)); if (outcome.kind === 'sent') said.push({ text: shown(message), id: messageId, message }); return outcome; } },
    sleep: async () => {}, onLine: () => { state.lines += 1; }, showing: new Map(),
    ...guarded({ db: f.db, bot: running }, {
      writer: plainWriter,
      download: async ({ id: file }) => { const bytes = state.files.get(file); if (!bytes) throw new MailtrixError('network_error', 'no such file at the fake'); return bytes; },
      ports: { runnerFor: (accountId) => runnerOf(accountId, model, egress), findFolder: (_account, folder) => state.folder(folder), onWork: () => { state.work += 1; } },
    }),
  };
  return { context, said, state, stop, lines: () => f.db.prepare('SELECT text FROM chat_outbox ORDER BY id').all().map((row) => String(row['text'])) };
}

/** Asks `model` as the real runner would, without its limits and its log. */
function runnerOf(accountId: string, model: FakeModel | null, egress: Egress): LlmRunner {
  return {
    hasModel: () => model !== null,
    async ask<T>(_owner: unknown, question: Question<T>) {
      if (!model) return { answer: null, reason: null };
      try { return await askFake(question, accountId, model, typeof egress === 'function' ? egress() : egress); } catch (error) {
        if (error instanceof MailtrixError && error.code === 'llm_invalid_output') return { answer: null, reason: error.code };
        throw error;
      }
    },
  } as unknown as LlmRunner;
}

/** Talks to a bot as its listed user, with the parts that a running worker puts together. */
export function talk(f: Parameters<typeof chatContext>[0] & Parameters<typeof approving>[0], options: NonNullable<Parameters<typeof chatContext>[1]> & { conversation: number }) {
  const chat = chatContext(f, options);
  const { context, said } = chat;
  const now = () => f.clock.now().getTime();
  /** What the bot wrote or put into its outbox for this message. */
  const send = async (typed: string | null, more: { quoted?: string; files?: ChatFile[]; leftOut?: Payload['leftOut'] } = {}): Promise<string> => {
    const before = { said: said.length, lines: chat.lines().length };
    key += 1;
    const id = insertInbox(f.db, { botId: context.bot.id, key: `t${key}`, conversationId: options.conversation, sentAt: now(), payload: { typed, quoted: more.quoted ?? null, files: more.files ?? [], leftOut: more.leftOut ?? null } satisfies Payload }, now());
    const row = waitingMessages<Payload>(f.db, options.conversation).find((one) => one.id === id)!;
    const reading = codeIn(context, row);
    if (reading) {
      const decided = await takeCode(context, row, reading);
      if (decided) await carryOutConfirmed({ approving: approving(f), writer: context.plainWriter, checkpointNow: () => {}, stop: chat.stop.signal, abort: chat.stop.signal, assertAlive: () => {}, reach: async () => {} }, decided.accepted);
    } else if (isCancel(context, row)) await takeCancel(context, row);
    else await dealWith(context, row, 180_000);
    return [...said.slice(before.said).map(({ text }) => text), ...chat.lines().slice(before.lines)].join('\n');
  };
  /** Of the newest preview. */
  const code = (): string => CODE_LINE.exec(said.at(-1)?.text ?? '')?.[1] ?? assert.fail(`no code in: ${said.at(-1)?.text}`);
  return { ...chat, send, code, confirm: () => send(code()) };
}

/** The workers of a bot, one after the other, each with the settings of its time. What waits is dealt with by the real lanes. */
export function workers(f: Parameters<typeof chatContext>[0] & { rows: (sql: string) => string[] }, options: NonNullable<Parameters<typeof chatContext>[1]> & { conversation: number }) {
  const said: string[] = [];
  const loaded: string[] = [];
  /** Runs while a file is on its way. */
  const during = { load: () => {} };
  const now = () => f.clock.now().getTime();
  const put = (typed: string | null, files: ChatFile[] = []): number => {
    key += 1;
    return insertInbox(f.db, { botId: 'bot', key: `w${key}`, conversationId: options.conversation, sentAt: now(), payload: { typed, quoted: null, files, leftOut: null } satisfies Payload }, now());
  };
  const start = () => {
    immediate(f.db, () => { recoverBot(f.db, 'bot', now()); });
    const { context, state, stop } = chatContext(f, options);
    const { say } = context.speaker;
    context.speaker.say = async (chat, message, ...rest) => { const outcome = await say(chat, message, ...rest); if (outcome.kind === 'sent') said.push(shown(message)); return outcome; };
    const { load } = context;
    context.load = (file, ...rest) => { loaded.push(file.id); during.load(); return load(file, ...rest); };
    const tasks = new Set<Promise<void>>();
    const failures: unknown[] = [];
    const lanes = new Lanes(context, {
      slots: new Slots(4), turnMs: 180_000, confirming: async (decide) => { await decide(); }, track: (task) => { const kept = task.finally(() => { tasks.delete(kept); }); tasks.add(kept); },
      fail: (error) => { failures.push(error); stop.abort(); }, log: (event, code) => { failures.push(`${event} ${code}`); },
    });
    lanes.look();
    /** Until nothing runs, with every line that waits. */
    const end = async () => { while (tasks.size > 0) await Promise.all(tasks); if (!stop.signal.aborted) await deliverLines(context); };
    return { state, stop, failures, end };
  };
  return { said, loaded, during, put, start, inbox: () => f.rows('SELECT state FROM chat_inbox ORDER BY id') };
}
