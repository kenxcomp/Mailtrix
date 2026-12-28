import { BARE_CODE, CONFIRM_WITH_CODE } from '../domain/contracts/chat-names.ts';

/** What the conversation knows when a message comes. */
export interface CodeFacts {
  /** A preview is being shown or waits for its code. */
  isOpen: boolean;
  /** Whether this was the code of anything that was ever shown here. */
  isKnown: (code: string) => boolean;
  /** The name of the bot, as in a command that is addressed to it. */
  botName: string;
}
/** `foreign`: a code for another bot of the group. */
export type CodeReading = { code: string } | 'foreign' | null;

/**
 * The first look at every typed message (plan 4B, section 6.8), before a command, a model or an entry. What it takes for a
 * code goes nowhere else. "Yes", or a code in a sentence, is none.
 */
export function readCode(typed: string, { isOpen, isKnown, botName }: CodeFacts): CodeReading {
  const text = typed.trim();
  const explicit = CONFIRM_WITH_CODE.exec(text);
  if (explicit) return explicit[1] !== undefined && explicit[1].toLowerCase() !== botName.toLowerCase() ? 'foreign' : { code: explicit[2]!.toLowerCase() };
  const bare = BARE_CODE.exec(text)?.[1]?.toLowerCase();
  // Without any of these signs it is a word, such as "facade".
  return bare !== undefined && (isOpen || /\d/.test(bare) || isKnown(bare)) ? { code: bare } : null;
}
