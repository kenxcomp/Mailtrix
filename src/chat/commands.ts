import { getAccount } from '../storage/accounts.ts';
import { CHAT_COMMANDS, CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import { MailtrixError } from '../domain/errors.ts';
import { openConfirmation } from '../storage/chat-confirmations.ts';
import { accountsOfBot, getConversation, setConversationAccount } from '../storage/chat-conversations.ts';
import { listUploads } from '../storage/chat-files.ts';
import { finishMessage } from '../storage/chat-inbox.ts';
import { readTransaction } from '../storage/transaction.ts';
import { USAGE, type Command } from './command-parser.ts';
import { endOpen } from './confirm.ts';
import type { ChatContext, Turn } from './context.ts';
import { reviseDraft, startDraft } from './drafting.ts';
import { proposeLine } from './proposals/instructions.ts';
import { takeStep } from './steps.ts';
import type { ChatMessage } from './transport.ts';
import { code, currentDraft, own, showDraft, showUploads } from './views.ts';

export const helpText = (): string => [
  'Commands:', ...CHAT_COMMANDS.filter((name) => name !== 'confirm').map((name) => USAGE[name]), '',
  'Mail has short names such as m1, which /unread and /search give it. Every change is shown first and needs the code below its preview. Everything else can be said in your own words, if a model is set up.',
].join('\n');

/** Does what a command says (plan 4B, section 6.7). Resolves with the answer, or null if a preview was shown. Needs no model. */
export async function runCommand(c: ChatContext, t: Turn, command: Command): Promise<ChatMessage | null> {
  switch (command.does) {
    case 'help': return [code([helpText()])];
    case 'account': return account(c, t, command.id);
    case 'cancel': return cancel(c, t);
    case 'status': return status(c, t);
    case 'uploads': return showUploads(c, t).shown;
    case 'draft': {
      const { kind, mail, to } = command;
      await startDraft(c, t, { kind, ...(mail === undefined ? {} : { mail }), ...(to === undefined ? {} : { to }) });
      return showDraft(c, t).shown;
    }
    case 'body': await reviseDraft(c, t, { body: command.text }); return showDraft(c, t).shown;
    case 'remember': return said(await proposeLine(c, t, command.text));
    case 'step': {
      if (command.step.step === 'reply') return null;
      const result = await takeStep(c, t, command.step);
      return 'ended' in result ? said(result.text) : result.shown;
    }
  }
}
const said = (text: string | null): ChatMessage | null => (text === null ? null : [own(text)]);

/** Only the user changes the account. Nothing of the old one stays in reach, and its open preview is worth nothing any more. */
async function account(c: ChatContext, t: Turn, id: string | null): Promise<ChatMessage> {
  const { db } = c;
  if (id === null) return [code(['Accounts of this bot:', ...accountsOfBot(db, c.bot.id).map((one) => `${one === t.accountId ? '*' : ' '} ${one} (${getAccount(db, one)?.address ?? ''})`), 'Change with: /account <id>'])];
  await c.writer.runShared(() => {
    const conversation = getConversation(db, t.conversationId);
    if (!conversation || !accountsOfBot(db, c.bot.id).includes(id)) throw new MailtrixError('not_found', 'this bot has no such account; see /account');
    if (conversation.accountId !== id) {
      endOpen(c, t.conversationId, 'changed', c.now());
      setConversationAccount(db, conversation, id);
    }
    finishMessage(db, t.inboxId);
  });
  return [code([`Account: ${id} (${getAccount(db, id)?.address ?? ''})`])];
}

export async function cancel(c: ChatContext, t: Pick<Turn, 'conversationId' | 'inboxId'>): Promise<ChatMessage> {
  const hadOne = await c.writer.runShared(() => {
    finishMessage(c.db, t.inboxId);
    return endOpen(c, t.conversationId, 'rejected', c.now());
  });
  return [own(hadOne ? CHAT_TEXT.ended.rejected : 'There is nothing to cancel.')];
}

function status(c: ChatContext, t: Turn): ChatMessage {
  return readTransaction(c.db, () => {
    const draft = currentDraft(c.db, t);
    const open = openConfirmation(c.db, t.conversationId);
    const account = getAccount(c.db, t.accountId)!;
    return [code([
      `Account: ${t.accountId} (${account.address})`, `Bot: ${c.bot.id}, shows ${c.bot.content === 'full' ? 'the text of mail' : 'sender, subject and date of mail, not its text'}`,
      `Model: ${c.ports.runnerFor(t.accountId).hasModel(account) ? 'set up' : 'none, commands only'}`, `Draft: ${draft ? `revision ${draft.revision}, see /draft` : 'none'}`,
      `Files that wait: ${listUploads(c.db, t, c.now()).length}`, open === null ? 'No preview waits for its code.' : 'A preview waits for its code. End it with /cancel',
    ])];
  });
}
