import { sectionAnswerSchema, type SectionAnswer } from '../domain/contracts/hub-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { sanitize } from '../content/boundary.ts';
import { invalidOutput, parseJson } from '../triage/llm/answer.ts';
import type { Question } from '../triage/ports.ts';
import { schedulePrompt, type SectionQuestion } from './prompt.ts';

/** For providers that can constrain the output. */
export const SECTION_JSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['noteworthy', 'text'], properties: { noteworthy: { type: 'boolean' }, text: { type: 'string' } },
} as const;

/** `assertHeld` runs in the transaction that authorizes the question, and throws if the run may not go on. */
export function sectionQuestion(section: SectionQuestion, assertHeld: () => void): Question<SectionAnswer> {
  return {
    purpose: 'schedule', messageId: null, schema: () => SECTION_JSON_SCHEMA,
    prompt(content, { instructions }) {
      assertHeld();
      return schedulePrompt(section, content, instructions);
    },
    parse(text, clean) {
      const answer = parseJson(sectionAnswerSchema, text);
      const said = sanitize(clean(answer.text, LIMITS.sectionAnswerMaxChars)).trim();
      if (answer.noteworthy && said === '') throw invalidOutput('the model said that something is noteworthy, but not what');
      return { noteworthy: answer.noteworthy, text: said };
    },
  };
}
