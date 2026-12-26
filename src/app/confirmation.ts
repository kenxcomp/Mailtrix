import { MailtrixError } from '../domain/errors.ts';
import type { Confirm } from './write-services.ts';

/** Asks the person at the terminal and compares the answer. Anything but `expected` changes nothing. */
export async function confirmed(confirm: Confirm | undefined, expected: string, text: string): Promise<void> {
  if (!confirm) throw new MailtrixError('invalid_input', 'this needs a confirmation at a terminal');
  if ((await confirm({ text })).trim() !== expected) throw new MailtrixError('invalid_input', 'not confirmed; nothing was changed');
}
