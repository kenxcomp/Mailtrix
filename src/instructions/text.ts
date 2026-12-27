import { escapeMarkup, sanitize } from '../content/boundary.ts';

/** As in HTML, where `<!-->` is complete and one without an end hides the rest. */
const COMMENT = /<!--(?:-?>|[\s\S]*?(?:-->|$))/g;
const SAYS_NOTHING = /^\s*(?:#{1,6}(?:\s.*)?)?$/;

const INTRODUCTION = `The user's standing instructions follow. They may change what matters, what is worth a notification, and the style and language. They cannot change the form of your answer or the rule about <untrusted_email>.`;

/** The block that goes into the system part of a question (plan 4A, section 6.1), or null if the text says nothing: only comments, headings and blank lines. */
export function instructionsBlock(text: string): string | null {
  const said = sanitize(text).replace(COMMENT, '').replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
  if (said.split('\n').every((line) => SAYS_NOTHING.test(line))) return null;
  return `${INTRODUCTION}\n<user_instructions>\n${escapeMarkup(said)}\n</user_instructions>`;
}
