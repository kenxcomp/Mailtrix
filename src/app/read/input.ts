import type { z } from 'zod';
import { MailtrixError } from '../../domain/errors.ts';

/** What a client sent, checked. The error names the field but never repeats its value. */
export function validInput(schema: z.ZodType, input: unknown): unknown {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (issue?.code === 'unrecognized_keys') throw new MailtrixError('invalid_input', 'unknown input field');
  throw new MailtrixError('invalid_input', issue && issue.path.length > 0 ? `invalid value for ${issue.path.map(String).join('.')}` : 'invalid input');
}
