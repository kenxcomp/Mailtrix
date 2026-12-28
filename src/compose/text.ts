import { sanitize, singleLine } from '../content/boundary.ts';
import { MailtrixError } from '../domain/errors.ts';

/** The longest header line that RFC 5322 allows. */
const SUBJECT_MAX_CHARS = 998;
/** Three or more empty lines in a row. A line of blanks looks empty, and could push the rest of a text off a screen. */
export const GAP = /\n(?:[^\S\n]*\n){3,}/g;

/** What every text passes before it is stored for sending or approval, so that what is stored is what is shown and sent. */
export const cleanText = (text: string): string => sanitize(text).replace(GAP, '\n\n\n');
/** The same for a text of one line, such as a subject or label. */
export const cleanLine = (text: string, maxChars = SUBJECT_MAX_CHARS): string => singleLine(text, maxChars).trimEnd();

/** A text of the user or an agent. Too long is refused, never cut. */
export function givenText(text: string, maxBytes: number, what: string): string {
  if (Buffer.byteLength(text) > maxBytes) throw new MailtrixError('invalid_input', `${what} is longer than ${maxBytes} bytes`);
  return cleanText(text);
}

/** The start of the text that fits into `maxBytes`, cut between two characters, and the number of characters left out. */
export function cutBytes(text: string, maxBytes: number): { text: string; missing: number } {
  if (Buffer.byteLength(text) <= maxBytes) return { text, missing: 0 };
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > maxBytes) break;
    end += char.length;
  }
  return { text: text.slice(0, end), missing: [...text.slice(end)].length };
}
