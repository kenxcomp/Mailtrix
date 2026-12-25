import { CATEGORIES, SEVERITIES } from '../../domain/contracts/enums.ts';
import { modelAnswerSchema, type ModelAnswer } from '../../domain/contracts/schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';

/** For providers that can constrain the output. None enforces string lengths, so `parseAnswer` still checks everything. */
export const ANSWER_JSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['category', 'severity', 'summary', 'reason'],
  properties: {
    category: { type: 'string', enum: [...CATEGORIES] }, severity: { type: 'string', enum: [...SEVERITIES] },
    summary: { type: 'string' }, reason: { type: 'string' },
  },
} as const;

/** Exactly one JSON object with exactly the agreed fields. Nothing is repaired or guessed. */
export function parseAnswer(text: string): ModelAnswer {
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const result = modelAnswerSchema.safeParse(value);
  if (!result.success) throw invalidOutput('the model answer does not have the agreed form');
  return result.data;
}

export function invalidOutput(message: string): MailtrixError { return new MailtrixError('llm_invalid_output', message); }
