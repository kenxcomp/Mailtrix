import { z } from 'zod';
import { CHAT_BOT_KINDS, CHAT_BOT_STATES, CHAT_CONTENTS, CHAT_TYPES, MAIL_HANDLE, type ConfirmationKind } from './chat-names.ts';
import { CATEGORIES, SEVERITIES } from './enums.ts';
import { LIMITS } from './limits.ts';
import { ruleActionSchema, ruleMatchSchema, sectionIdSchema } from './schemas.ts';
import { BODY_FORMATS } from './writes.ts';

/** Secrets, model steps, stored and `--json` shapes of the chat bots (plan 4B, section 8). */

const id = z.string().min(1).max(64);
const epochMs = z.number().int();
/** Lower case letters, digits and dashes, as for a channel. */
export const chatBotIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);

/** The JSON of `--secrets-stdin`, and inside the Keychain item of a bot. */
export const chatSecretSchemas = {
  telegram: z.strictObject({ token: z.string().regex(/^\d{1,20}:[A-Za-z0-9_-]{10,200}$/) }),
  feishu: z.strictObject({ app_id: z.string().regex(/^cli_[A-Za-z0-9]{1,100}$/), app_secret: z.string().regex(/^[A-Za-z0-9]{10,200}$/) }),
} as const satisfies Record<(typeof CHAT_BOT_KINDS)[number], z.ZodType>;
export type FeishuAppSecret = z.infer<(typeof chatSecretSchemas)['feishu']>;

/* ---------- Answers of a model ---------- */

const mail = z.string().regex(MAIL_HANDLE);
const mails = z.array(mail).min(1).max(LIMITS.chatBatchMax);
const addresses = z.array(z.string().min(1).max(320)).max(LIMITS.recipientsMax);
/** Notes from which the text of the draft is written, by a question of its own. No step holds the finished text. */
const intent = z.string().min(1).max(LIMITS.draftIntentMaxChars);
const place = z.number().int().min(1).max(1000);
const ruleId = z.number().int().min(1);
const rows = z.number().int().min(1).max(20).optional();
const empty = <T extends string>(step: T) => z.strictObject({ step: z.literal(step) });

export const chatProposalSchema = z.discriminatedUnion('action', [
  /** The current draft of the conversation. */
  z.strictObject({ action: z.literal('send') }),
  z.strictObject({ action: z.literal('archive'), mail: mails }),
  z.strictObject({ action: z.literal('delete'), mail, permanent: z.boolean().optional() }),
  z.strictObject({ action: z.literal('label'), mail: mails, label: z.string().min(1).max(LIMITS.ruleTextMaxChars) }),
  z.strictObject({ action: z.literal('move'), mail: mails, folder: z.string().min(1).max(LIMITS.ruleTextMaxChars) }),
  z.strictObject({ action: z.literal('category'), mail, category: z.enum([...CATEGORIES, 'reset']) }),
  /** A section id or `none`. */
  z.strictObject({ action: z.literal('section'), mail, section: z.string().min(1).max(64) }),
  /** Without `account_id` in `match`: the program sets it. */
  z.strictObject({ action: z.literal('rule_add'), rule: z.strictObject({ name: z.string().min(1).max(LIMITS.ruleTextMaxChars), match: z.record(z.string(), z.unknown()), action: ruleActionSchema }) }),
  /** The number that the list of rules shows, which is the id of the rule. */
  z.strictObject({ action: z.literal('rule_enable'), rule: ruleId }),
  z.strictObject({ action: z.literal('rule_disable'), rule: ruleId }),
  z.strictObject({ action: z.literal('rule_remove'), rule: ruleId }),
]);
export type ChatProposalInput = z.output<typeof chatProposalSchema>;

/** One answer of the model is one step. */
export const chatStepSchema = z.discriminatedUnion('step', [
  z.strictObject({ step: z.literal('list_mail'), min_severity: z.enum(SEVERITIES).optional(), limit: rows }),
  z.strictObject({ step: z.literal('search_mail'), query: z.string().min(1).max(500), from: z.string().min(1).max(320).optional(), limit: rows }),
  z.strictObject({ step: z.literal('show_mail'), mail }),
  empty('show_draft'), empty('list_rules'), empty('list_sections'), empty('show_instructions'),
  z.strictObject({ step: z.literal('draft_new'), to: addresses.min(1), cc: addresses.optional(), subject: z.string().max(998), intent, format: z.enum(BODY_FORMATS).optional() }),
  z.strictObject({ step: z.literal('draft_reply'), mail, all: z.boolean().optional(), cc: addresses.optional(), intent, format: z.enum(BODY_FORMATS).optional() }),
  z.strictObject({ step: z.literal('draft_forward'), mail, to: addresses.min(1), cc: addresses.optional(), intent: intent.optional(), format: z.enum(BODY_FORMATS).optional() }),
  /** At least one change. `wish` says how the text has to change; `cc: []` removes every one. */
  z.strictObject({ step: z.literal('revise_draft'), wish: intent.optional(), subject: z.string().max(998).optional(), to: addresses.min(1).optional(), cc: addresses.optional(), format: z.enum(BODY_FORMATS).optional() })
    .refine(({ step: _, ...changes }) => Object.values(changes).some((value) => value !== undefined), 'at least one change is required'),
  /** An upload of the conversation by its number in the list, or attachments of the original of a forward. Exactly one of both. */
  z.strictObject({ step: z.literal('attach'), upload: place.optional(), original: z.union([z.literal('all'), z.array(place).min(1).max(LIMITS.attachmentsMax)]).optional() })
    .refine((step) => (step.upload === undefined) !== (step.original === undefined), 'exactly one of both is required'),
  z.strictObject({ step: z.literal('detach'), file: place }),
  /** Has no arguments, so that nothing from a mail can come into the question for the edit. */
  empty('edit_instructions'),
  z.strictObject({ step: z.literal('propose'), proposal: chatProposalSchema }),
  z.strictObject({ step: z.literal('reply'), text: z.string().min(1).max(LIMITS.chatReplyMaxChars) }),
]);
export type ChatStep = z.output<typeof chatStepSchema>;

const passage = z.string().min(1).max(LIMITS.instructionsMaxBytes);
/** The answer to the question for a change of the instructions. `find` must occur exactly once in the text as it is at that edit. */
export const instructionEditSchema = z.discriminatedUnion('result', [
  z.strictObject({ result: z.literal('none') }),
  z.strictObject({
    result: z.literal('edit'),
    edits: z.array(z.discriminatedUnion('op', [
      z.strictObject({ op: z.literal('replace'), find: passage, text: z.string().max(LIMITS.instructionsMaxBytes) }),
      z.strictObject({ op: z.literal('append'), text: passage }),
      z.strictObject({ op: z.literal('remove'), find: passage }),
    ])).min(1).max(20),
  }),
]);
export type InstructionEdit = z.output<typeof instructionEditSchema>;

/* ---------- `chat_confirmations.content_json` ---------- */

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const requests = z.array(z.strictObject({ id: z.string().length(36), payload_sha256: sha256 }));
/**
 * `replaces`: the SHA-256 of what the change takes the place of, null where there is nothing. For the instructions that
 * of the text in force; else of the JSON of the same form as `value`, with what is stored now. A category or section that is
 * not set yet is no nothing: it is that JSON with null in its place.
 */
const local = <T extends z.ZodType>(value: T) => z.strictObject({ value, replaces: sha256.nullable() });
const rule = { name: z.string(), match: ruleMatchSchema, action: ruleActionSchema };
const storedRule = local(z.strictObject({ rule_id: ruleId, ...rule, enabled: z.boolean() }));
export const CONFIRMATION_CONTENT_SCHEMAS = {
  request: z.strictObject({ requests: requests.length(1) }),
  /** In the order in which they are carried out. */
  batch: z.strictObject({ requests: requests.min(2).max(LIMITS.chatBatchMax) }),
  /** The complete new text. */
  instructions: local(z.strictObject({ text: z.string() })),
  /** Null: back to what the model or a rule said. */
  category: local(z.strictObject({ message_id: z.number().int(), category: z.enum(CATEGORIES).nullable() })),
  section: local(z.strictObject({ subscription_id: z.number().int(), section: sectionIdSchema.nullable() })),
  rule_add: local(z.strictObject(rule)),
  /** `enabled` is what the change leads to. For a removal the rule as it is. */
  rule_enable: storedRule, rule_disable: storedRule, rule_remove: storedRule,
} as const satisfies Record<ConfirmationKind, z.ZodType>;
export type ConfirmationContent<K extends ConfirmationKind = ConfirmationKind> = z.output<(typeof CONFIRMATION_CONTENT_SCHEMAS)[K]>;

/* ---------- CLI --json ---------- */

/** Ids and names of bots, users and chats are the user's own settings and not wrapped. */
export const CHAT_RESULT_SCHEMAS = {
  /** By id. */
  'chat list': z.strictObject({
    bots: z.array(z.strictObject({
      id: chatBotIdSchema, kind: z.enum(CHAT_BOT_KINDS),
      /** Null for Telegram. */
      host: z.string().nullable(),
      name: z.string(), external_id: z.string(), content: z.enum(CHAT_CONTENTS),
      /** The first one is the one a new conversation starts with. */
      account_ids: z.array(id), user_ids: z.array(z.string()), chat_ids: z.array(z.string()),
      enabled: z.boolean(), discover: z.boolean(), state: z.enum(CHAT_BOT_STATES), last_ok_at: epochMs.nullable(), last_error: z.string().nullable(),
    })),
  }),
  /** Newest first. */
  'chat senders': z.strictObject({
    senders: z.array(z.strictObject({ user_id: z.string(), chat_id: z.string(), chat_type: z.enum(CHAT_TYPES), count: z.number().int(), last_at: epochMs })),
  }),
  /** `sent_to` is empty without `--send`. */
  'chat test': z.strictObject({ ok: z.literal(true), name: z.string(), external_id: z.string(), sent_to: z.array(z.string()) }),
} as const;
