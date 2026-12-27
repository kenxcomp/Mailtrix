import { unanswered } from '../app/revise-draft.ts';
import { required } from '../app/service-context.ts';
import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import { chatStepSchema, type ChatStep } from '../domain/contracts/chat-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import { addEntry, type Entry } from '../storage/chat-entries.ts';
import { finishMessage } from '../storage/chat-inbox.ts';
import { parseJson } from '../triage/llm/answer.ts';
import type { Question } from '../triage/ports.ts';
import { STEP_FORM } from './answer-forms.ts';
import { helpText } from './commands.ts';
import type { ChatContext, Turn } from './context.ts';
import { stepPrompt, type Taken } from './history.ts';
import { filterReply } from './output-filter.ts';
import { BotChanged } from './inbound.ts';
import { say } from './say.ts';
import { assertCurrent, modelOf } from './standing.ts';
import { takeStep } from './steps.ts';
import { accountLines, code, own, sentence, type Told } from './views.ts';

/** Answers without the agreed form that are asked again. */
const INVALID_MAX = 2;
/** A longer result is left out as a whole: a part could end inside of the marks around untrusted text. */
const ENTRY_MAX = 6_000;
const plain = (metadata: string): Told => ({ metadata, full: null });

/** One message to a model, step by step (plan 4B, section 6.6). `first`: what the program knows already, such as files that came with it. */
export async function runTurn(c: ChatContext, t: Turn, { earlier, message, first }: { earlier: readonly Entry[]; message: string | null; first: readonly Taken[] }): Promise<void> {
  const owner = required(getAccount(c.db, t.accountId), 'account');
  const runner = modelOf(c, t.accountId);
  const taken: Taken[] = [];
  /** Whether a body or summary was in any question of this turn. */
  let usedMail = false;
  let invalid = 0;
  const isFull = c.bot.content === 'full';
  while (taken.length < LIMITS.chatStepsMax) {
    const question: Question<ChatStep> = {
      purpose: 'chat', messageId: null, schema: () => STEP_FORM,
      prompt(content, { instructions }) {
        const made = stepPrompt({ earlier, message, first, taken, isFull }, content, instructions);
        usedMail ||= made.usedMail;
        return made.request;
      },
      parse(answer, clean) {
        const step = parseJson(chatStepSchema, answer);
        return step.step === 'reply' ? { step: 'reply', text: clean(step.text, LIMITS.chatReplyMaxChars) } : step;
      },
    };
    const { answer: step, ...why } = await runner.ask(owner, question, t.signal);
    if (step === null) {
      const reason = 'reason' in why ? why.reason : null;
      if (reason === 'llm_invalid_output' && invalid + 1 < INVALID_MAX) {
        invalid += 1;
        taken.push({ step: 'an answer without the agreed form', told: plain('Nothing was done. Answer with exactly one of the JSON objects above.') });
        continue;
      }
      await say(c, t, [own(noAnswer(reason))]);
      return;
    }
    if (step.step === 'reply') {
      const text = filterReply(step.text);
      await remember(c, t, { role: 'bot', text, hasMail: usedMail, isTyped: false }, true);
      const about = accountLines(c, t);
      await say(c, t, [...(about.length > 0 ? [code(about)] : []), own(text)]);
      return;
    }
    const told = await take(c, { ...t, usedMail }, step);
    if (told === null) return;
    taken.push({ step: JSON.stringify(step), told, usedMail });
  }
  await say(c, t, [own(`This needs more than ${LIMITS.chatStepsMax} steps, so it was not finished. Ask for one thing at a time, or use a command: /help`)]);
}

/** Null when the turn is over. An error goes back to the model, which can do something else about it. */
async function take(c: ChatContext, t: Turn, step: Exclude<ChatStep, { step: 'reply' }>): Promise<Told | null> {
  const failed = (error: unknown): string => {
    if (!(error instanceof MailtrixError) || error instanceof BotChanged || t.signal.aborted || c.stop.aborted) throw error;
    return error.safeMessage;
  };
  // While the model answered, the user may have been taken off the lists.
  assertCurrent(c);
  if (step.step === 'propose' || step.step === 'edit_instructions') {
    let text: string | null;
    try {
      const result = await takeStep(c, t, step);
      text = 'ended' in result ? result.text : null;
    } catch (error) {
      text = `Nothing is proposed: ${failed(error)}.`;
    }
    // Not whether the user confirmed anything: a model never learns that.
    await remember(c, t, { role: 'tool', text: text === null ? 'A preview was shown to the user, who decides about it.' : 'The proposal was not possible. The user was told why.', hasMail: false, isTyped: false }, true);
    if (text !== null) await say(c, t, [own(text)]);
    return null;
  }
  try {
    const result = await takeStep(c, t, step);
    if ('ended' in result) return null;
    // Without bodies, so that a later question at a lower level can have it too.
    await remember(c, t, { role: 'tool', text: `${step.step}: ${result.told.metadata.length > ENTRY_MAX ? 'The result was too long to be kept.' : result.told.metadata}`, hasMail: false, isTyped: false });
    return result.told;
  } catch (error) {
    return plain(`Error: ${failed(error)}`);
  }
}

/** Text of the program and of a model, for the next question. `isLast`: the message is dealt with, unless the next worker has to do it again. */
const remember = (c: ChatContext, t: Turn, entry: Parameters<typeof addEntry>[2], isLast = false): Promise<void> => c.writer.runShared(() => {
  assertCurrent(c);
  addEntry(c.db, t, entry, c.now());
  if (isLast) finishMessage(c.db, t.inboxId);
});

function noAnswer(reason: Parameters<typeof unanswered>[0]): string {
  // Without a model, or where nothing may go to it, everything still works with commands.
  return reason === null || reason === 'egress_denied' ? `${CHAT_TEXT.noModel}\n\n${helpText()}` : `${sentence(unanswered(reason).safeMessage)} The commands work without a model: /help`;
}
