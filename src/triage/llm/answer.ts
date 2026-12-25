import { cutUnits, sanitize } from '../../content/boundary.ts';
import { createRedactor } from '../../credentials/redactor.ts';
import { CATEGORIES, SEVERITIES } from '../../domain/contracts/enums.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { modelAnswerSchema, type ModelAnswer } from '../../domain/contracts/schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Secret } from '../../domain/secret.ts';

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

/**
 * Removes the key of the request, in every form the redactor knows, from the text of the answer: the endpoint
 * may send it back, and the text is stored and shown. Works on the parsed answer, where no JSON escape can hide
 * it, and drops invisible characters first, because showing the text drops them too. There is no exception for
 * short keys: a dummy such as `none` costs a word of the summary, but never the answer. The marker can be longer
 * than the key, so the length limits are applied again.
 */
export function withoutKey(answer: ModelAnswer, key: Secret | null): ModelAnswer {
  if (key === null) return answer;
  const redactor = createRedactor();
  redactor.register(key);
  const clean = (text: string, maxChars: number) => cutUnits(redactor.redact(sanitize(text)), maxChars);
  return { ...answer, summary: clean(answer.summary, LIMITS.modelSummaryMaxChars), reason: clean(answer.reason, LIMITS.modelReasonMaxChars) };
}

export function invalidOutput(message: string): MailtrixError { return new MailtrixError('llm_invalid_output', message); }
