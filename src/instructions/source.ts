import { createHash } from 'node:crypto';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';

/** The form in which a text of instructions is stored and compared, whatever program wrote it. */
export const normalized = (text: string): string => text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
export const digestOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** A new text as it is stored. Too long is refused, never cut. */
export function validInstructions(given: string): string {
  const text = normalized(given);
  if (Buffer.byteLength(text) > LIMITS.instructionsMaxBytes) throw new MailtrixError('invalid_input', `the instructions are longer than ${LIMITS.instructionsMaxBytes} bytes`);
  if (!text.isWellFormed() || text.includes('\0')) throw new MailtrixError('invalid_input', 'the instructions must be plain text in UTF-8');
  return text;
}
