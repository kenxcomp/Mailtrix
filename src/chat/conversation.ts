import { escapeMarkup } from '../content/boundary.ts';
import { MailtrixError } from '../domain/errors.ts';
import { isKnownCode, openConfirmation } from '../storage/chat-confirmations.ts';
import { accountsOfBot, getConversation, setConversationAccount } from '../storage/chat-conversations.ts';
import { addEntry, listEntries, type Entry } from '../storage/chat-entries.ts';
import { finishMessage, startMessage, type InboxRow } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import { endForUser, runCommand } from './commands.ts';
import { parseCommand, type CommandReading } from './command-parser.ts';
import { answerCode } from './confirm.ts';
import type { ChatContext, Turn } from './context.ts';
import type { Decision } from './decide.ts';
import { readCode, type CodeReading } from './gate.ts';
import { passedOn, withoutCodes } from './history.ts';
import { BotChanged, type Payload } from './inbound.ts';
import { say } from './say.ts';
import { isAdmitted, isCodeAdmitted } from './standing.ts';
import { runTurn } from './turn.ts';
import type { ChatMessage } from './transport.ts';
import { takeFiles } from './uploads.ts';
import { code, own, sentence, showUploads } from './views.ts';

type Row = InboxRow<Payload>;
const LEFT_OUT = {
  forwarded_file: 'The file of a forwarded message is not taken. Send the file itself.', too_long: 'This message is too long to be read here. Send it in shorter ones.', other: 'Only text and files can be read here.',
} as const;
const PASSED_ON = 'This text of somebody else is kept as information only. Say in your own words what to do with it.';

/** The first look at a message, before a command, a model or an entry. Anything it finds goes nowhere else. */
export function codeIn(c: ChatContext, { conversationId, payload: { typed } }: Row): CodeReading {
  if (typed === null) return null;
  return readCode(typed, { isOpen: openConfirmation(c.db, conversationId) !== null, isKnown: (value) => isKnownCode(c.db, conversationId, value), botName: c.bot.name });
}
/** `/cancel` while there is something to end. It must not wait for a preview that is being shown. */
export const isCancel = (c: ChatContext, { conversationId, payload: { typed } }: Row): boolean => {
  const command = typed === null ? null : parseCommand(typed, c.bot.name);
  return isCommand(command) && command.does === 'cancel' && openConfirmation(c.db, conversationId) !== null;
};
const isCommand = (reading: CommandReading): reading is Exclude<CommandReading, string | null | { usage: string }> => typeof reading === 'object' && reading !== null && !('usage' in reading);

/** Deals with a code. Returns the confirmation whose work has to be carried out now. */
export async function takeCode(c: ChatContext, row: Row, reading: Exclude<CodeReading, null>): Promise<Decision> {
  if (reading !== 'foreign') return answerCode(c, row, reading.code);
  await c.plainWriter.runShared(() => { if (isCodeAdmitted(c, row)) finishMessage(c.db, row.id); });
  c.onLine();
  return null;
}
export async function takeCancel(c: ChatContext, row: Row): Promise<void> {
  const about = { conversationId: row.conversationId, inboxId: row.id };
  const answer = await c.writer.runShared(() => (isAdmitted(c, row) ? endForUser(c, about) : null));
  if (answer) await say(c, { ...about, signal: c.stop }, answer); else c.onLine();
}

/** Everything else, one message after the other. `turnMs`: the limit for all of it. Rejects only if this worker has to end. */
export async function dealWith(c: ChatContext, row: Row, turnMs: number): Promise<void> {
  const { db } = c;
  const { typed, quoted } = row.payload;
  const command = typed === null ? null : parseCommand(typed, c.bot.name);
  const begun = await c.writer.runShared(() => {
    const now = c.now();
    if (!isAdmitted(c, row) || !startMessage(db, row.id)) return null;
    // Not for this bot: not even an entry.
    if (command === 'foreign') { finishMessage(db, row.id); return null; }
    const conversation = getConversation(db, row.conversationId);
    if (!conversation) throw new BotChanged();
    let { accountId } = conversation;
    const accounts = accountsOfBot(db, c.bot.id);
    if (accountId === null || !accounts.includes(accountId)) {
      // The first one, as at the beginning.
      accountId = accounts[0] ?? null;
      setConversationAccount(db, conversation, accountId);
    }
    if (accountId === null) { finishMessage(db, row.id); queueLine(db, row.conversationId, 'This bot has no account any more.', now); return null; }
    const about = { conversationId: row.conversationId, accountId };
    const earlier = listEntries(db, about);
    const message = typed === null ? null : withoutCodes(db, row.conversationId, typed);
    // After a crash the entries are here already.
    if (row.attempts === 0) {
      if (quoted !== null) addEntry(db, about, { role: 'user', text: passedOn(withoutCodes(db, row.conversationId, quoted)), hasMail: false, isTyped: false }, now);
      if (message !== null) addEntry(db, about, { role: 'user', text: message, hasMail: false, isTyped: true }, now);
    }
    return { accountId, earlier, message };
  });
  if (!begun) { c.onLine(); return; }
  const limit = AbortSignal.timeout(turnMs);
  const t: Turn = { conversationId: row.conversationId, accountId: begun.accountId, inboxId: row.id, signal: AbortSignal.any([c.stop, limit]) };
  try {
    const answer = await answerOf(c, t, { row, command, earlier: begun.earlier, message: begun.message });
    if (answer) await say(c, { ...t, signal: c.stop }, answer);
  } catch (error) {
    if (c.stop.aborted || error instanceof BotChanged) throw error;
    if (!limit.aborted && !(error instanceof MailtrixError)) throw error;
    await say(c, { ...t, signal: c.stop }, [own(limit.aborted ? 'This took too long and was not finished. Ask for one thing at a time, or use a command: /help' : sentence((error as MailtrixError).safeMessage))]);
  }
  // An answer that a stop has cut off is given after the next start.
  c.stop.throwIfAborted();
  // The answer is out, so the next worker must not give it again.
  await c.plainWriter.runShared(() => { finishMessage(db, row.id); });
}

/** Null if the answer was given already. */
async function answerOf(c: ChatContext, t: Turn, { row, command, earlier, message }: { row: Row; command: CommandReading; earlier: readonly Entry[]; message: string | null }): Promise<ChatMessage | null> {
  const { quoted, files, leftOut } = row.payload;
  const notes: ChatMessage[number][] = leftOut === null ? [] : [own(LEFT_OUT[leftOut])];
  const isAlone = message === null && quoted === null;
  if (files.length > 0) notes.push(...await takeFiles(c, t, files, isAlone));
  if (message === null) return notes.length > 0 ? notes : quoted === null ? null : [own(PASSED_ON)];
  // The files count even if the rest takes long.
  if (notes.length > 0) await say(c, t, notes);
  if (command === 'unknown') return [own('There is no such command. See /help')];
  if (command !== null && typeof command === 'object' && 'usage' in command) return [code([`Write it like this: ${command.usage}`])];
  if (isCommand(command)) return runCommand(c, t, command);
  await runTurn(c, t, {
    earlier, message: [...(quoted === null ? [] : [passedOn(withoutCodes(c.db, t.conversationId, quoted))]), `<user_message>\n${escapeMarkup(message)}\n</user_message>`].join('\n'),
    first: files.length > 0 ? [{ step: 'files', told: showUploads(c, t).told }] : [],
  });
  return null;
}
