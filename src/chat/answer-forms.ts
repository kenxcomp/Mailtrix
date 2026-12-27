import { CATEGORIES, SEVERITIES } from '../domain/contracts/enums.ts';
import { CHAT_STEPS } from '../domain/contracts/chat-names.ts';
import { BODY_FORMATS } from '../domain/contracts/writes.ts';

/**
 * The forms of the answers for providers that constrain them. They are looser than the frozen ones, which every answer still
 * has to pass: such a provider refuses a schema with many optional fields, so the fields of all steps stand side by side,
 * and a rule has one action and one or two conditions.
 */
const text = { type: 'string' } as const;
const number = { type: 'integer' } as const;
const yes = { type: 'boolean' } as const;
const listOf = (items: object) => ({ type: 'array', items });
const object = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const action = (name: string, more: Record<string, object> = {}) => object({ action: { type: 'string', enum: [name] }, ...more });

const conditions: Record<string, object> = { from_address: text, from_domain: text, from_name_contains: text, subject_contains: text, body_contains: text, list_key: text, keywords_any: listOf(text), is_bulk: yes, has_attachment: yes };
const pairs = [['from_address', 'subject_contains'], ['from_domain', 'subject_contains'], ['from_address', 'keywords_any'], ['from_domain', 'keywords_any']];
const rule = object({
  name: text,
  match: { anyOf: [...Object.entries(conditions).map(([name, form]) => object({ [name]: form })), ...pairs.map((names) => object(Object.fromEntries(names.map((name) => [name, conditions[name]!]))))] },
  action: { anyOf: [object({ category: { type: 'string', enum: [...CATEGORIES] } }), object({ severity: { type: 'string', enum: [...SEVERITIES] } }), ...['mute', 'archive'].map((name) => object({ [name]: yes })), ...['digest_section', 'apply_label', 'move_to'].map((name) => object({ [name]: text }))] },
});
const proposal = {
  anyOf: [
    action('send'), action('archive', { mail: listOf(text) }), action('label', { mail: listOf(text), label: text }), action('move', { mail: listOf(text), folder: text }), action('delete', { mail: text, permanent: yes }),
    action('category', { mail: text, category: { type: 'string', enum: [...CATEGORIES, 'reset'] } }), action('section', { mail: text, section: text }), action('rule_add', { rule }),
    ...['rule_enable', 'rule_disable', 'rule_remove'].map((name) => action(name, { rule: number })),
  ],
};
export const STEP_FORM = {
  type: 'object', additionalProperties: false, required: ['step'],
  properties: {
    step: { type: 'string', enum: [...CHAT_STEPS] }, min_severity: { type: 'string', enum: [...SEVERITIES] }, limit: number, query: text, from: text, mail: text, all: yes, to: listOf(text), cc: listOf(text), subject: text,
    intent: text, wish: text, format: { type: 'string', enum: [...BODY_FORMATS] }, upload: number, original: { anyOf: [{ type: 'string', enum: ['all'] }, listOf(number)] }, file: number, proposal, text,
  },
} as const;

const edit = (op: string, more: Record<string, object>) => object({ op: { type: 'string', enum: [op] }, ...more });
export const EDIT_FORM = {
  type: 'object', additionalProperties: false, required: ['result'],
  properties: { result: { type: 'string', enum: ['none', 'edit'] }, edits: listOf({ anyOf: [edit('replace', { find: text, text }), edit('append', { text }), edit('remove', { find: text })] }) },
} as const;
