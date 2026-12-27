import { z } from 'zod';
import {
  ACCOUNT_STATES, CATEGORIES, PRIORITIES, SECURITY_LEVELS, SEVERITIES, SIGNAL_CODES, type SignalCode,
} from './enums.ts';
import { LIMITS } from './limits.ts';
import { DRAFT_TARGETS } from './writes.ts';

const signalCode = z.enum(SIGNAL_CODES as [SignalCode, ...SignalCode[]]);
/** The user's own notes, written out by a model. */
const draftIntent = z.string().min(1).max(LIMITS.draftIntentMaxChars);
const ruleText = z.string().min(1).max(LIMITS.ruleTextMaxChars);
/** `none` is reserved for "no section". */
export const sectionIdSchema = z.string().regex(/^(?!none$)[a-z0-9-]{1,64}$/);

/* ---------- Rulebook ---------- */

export const ruleMatchSchema = z.strictObject({
  account_id: z.string().min(1).optional(),
  from_address: z.string().min(1).optional(),
  /** Includes subdomains. */
  from_domain: z.string().min(1).optional(),
  /** Case-insensitive substring. */
  subject_contains: z.string().min(1).max(200).optional(),
  body_contains: z.string().min(1).max(200).optional(),
  is_bulk: z.boolean().optional(),
  has_attachment: z.boolean().optional(),
  min_security_level: z.enum(SECURITY_LEVELS).optional(),
  /** Case-insensitive substring of the sender's name. */
  from_name_contains: ruleText.optional(),
  /** Any one of them in the subject or the body text, case-insensitive. */
  keywords_any: z.array(ruleText).min(1).max(LIMITS.ruleKeywordsMax).optional(),
  /** The effective category. A rule with this condition cannot set `category`. */
  category: z.enum(CATEGORIES).optional(),
  security_codes_any: z.array(signalCode).min(1).optional(),
  /** Exact list id, case-insensitive. */
  list_key: z.string().min(1).max(1000).optional(),
  /** An earlier message of the thread was triaged with at least this severity. */
  min_thread_severity: z.enum(SEVERITIES).optional(),
  /** A visible message of the thread is flagged by the user. */
  thread_flagged: z.boolean().optional(),
  /** The sender's own claim. Mail without a known priority header matches none. */
  priority: z.enum(PRIORITIES).optional(),
}).refine((m) => Object.values(m).some((v) => v !== undefined), 'at least one condition is required');
export type RuleMatch = z.infer<typeof ruleMatchSchema>;

export const ruleActionSchema = z.strictObject({
  category: z.enum(CATEGORIES).optional(),
  severity: z.enum(SEVERITIES).optional(),
  /** Suppresses the notification only. */
  mute: z.literal(true).optional(),
  /** Digest section of the subscription. The section must exist. */
  digest_section: sectionIdSchema.optional(),
  /*
   * The acting ones (plan 3, section 6.7). A rule with one of them needs the user's confirmation and cannot use the
   * conditions `category` and `min_thread_severity`. There is none for sending, forwarding or deleting, and there never will be.
   */
  apply_label: z.string().min(1).max(LIMITS.ruleTextMaxChars).optional(),
  archive: z.literal(true).optional(),
  quarantine: z.literal(true).optional(),
  /** An existing folder. Needs the condition `account_id` with an IMAP account, which the service checks. */
  move_to: z.string().min(1).max(LIMITS.ruleTextMaxChars).optional(),
  kenotex: z.enum(['todo', 'event']).optional(),
  draft: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('reply'), intent: draftIntent, save: z.enum(DRAFT_TARGETS).optional() }),
    z.strictObject({ kind: z.literal('forward'), intent: draftIntent, to: z.array(z.string().min(1).max(320)).min(1).max(LIMITS.recipientsMax), save: z.enum(DRAFT_TARGETS).optional() }),
  ]).optional(),
}).refine((a) => Object.values(a).some((v) => v !== undefined), 'at least one action is required')
  .refine((a) => a.move_to === undefined || (a.archive === undefined && a.quarantine === undefined), 'move_to cannot stand together with archive or quarantine');
export type RuleAction = z.infer<typeof ruleActionSchema>;
/** The actions that change something outside of Mailtrix or write a draft. */
export const ACTING_RULE_ACTIONS = ['apply_label', 'archive', 'quarantine', 'move_to', 'kenotex', 'draft'] as const satisfies readonly (keyof RuleAction)[];
/** A model's answer can decide them. */
export const MODEL_DEPENDENT_CONDITIONS = ['category', 'min_thread_severity'] as const satisfies readonly (keyof RuleMatch)[];

/* ---------- Model answer ---------- */

export const modelAnswerSchema = z.strictObject({
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  summary: z.string().max(LIMITS.modelSummaryMaxChars),
  reason: z.string().max(LIMITS.modelReasonMaxChars),
  /** Only asked for when the question held standing instructions. Missing means true. */
  notify: z.boolean().optional(),
});
export type ModelAnswer = z.infer<typeof modelAnswerSchema>;

/* ---------- MCP and CLI --json ---------- */

/** A string from mail, a mail server or a model. Angle brackets never survive inside the boundary. */
export const wrappedSchema = z.string().regex(/^<untrusted_email>[^<>]*<\/untrusted_email>$/u);

const id = z.string().min(1).max(64);
const epochMs = z.number().int();

export const senderSchema = z.strictObject({ name: wrappedSchema.nullable(), address: wrappedSchema.nullable() });
export const securitySchema = z.strictObject({ level: z.enum(SECURITY_LEVELS), codes: z.array(signalCode) });

export const messageRowSchema = z.strictObject({
  id, thread_id: id, account_id: id,
  subject: wrappedSchema,
  from: senderSchema,
  received_at: epochMs,
  unread: z.boolean(),
  /** Null until the message has been triaged. */
  category: z.enum(CATEGORIES).nullable(),
  severity: z.enum(SEVERITIES).nullable(),
  summary: wrappedSchema.nullable(),
  security: securitySchema,
});
export type MessageRow = z.infer<typeof messageRowSchema>;

const accountId = z.string().min(1).max(64).optional();
const limit = z.number().int().min(1).max(LIMITS.listLimitMax).optional();
const cursor = z.string().max(500).optional();
const nextCursor = z.string().nullable();

export const attachmentSchema = z.strictObject({
  name: wrappedSchema.nullable(), type: wrappedSchema.nullable(), size: z.number().int().nullable(),
});

/** The user's own text, so the title is not wrapped. */
const section = z.strictObject({ id: sectionIdSchema, title: z.string() }).nullable();
/** A section id, or `none` for what has no section. An unknown id is `not_found`. */
const sectionFilter = z.string().min(1).max(64).optional();

export const subscriptionSchema = z.strictObject({
  id, account_id: id,
  list_key: wrappedSchema,
  display_name: wrappedSchema.nullable(),
  sender_address: wrappedSchema.nullable(),
  has_unsubscribe: z.boolean(),
  message_count: z.number().int(),
  first_seen_at: epochMs, last_seen_at: epochMs,
  section,
});

/** Tool name -> input and result. The result is the JSON in the single text block. */
export const TOOL_SCHEMAS = {
  list_accounts: {
    input: z.strictObject({}),
    result: z.strictObject({
      accounts: z.array(z.strictObject({
        id, label: z.string(), provider: z.string(), state: z.enum(ACCOUNT_STATES),
        last_success_at: epochMs.nullable(), unread_count: z.number().int(),
      })),
    }),
  },
  list_unread: {
    input: z.strictObject({ account_id: accountId, min_severity: z.enum(SEVERITIES).optional(), limit, cursor }),
    result: z.strictObject({ messages: z.array(messageRowSchema), next_cursor: nextCursor }),
  },
  search_emails: {
    input: z.strictObject({
      query: z.string().min(1).max(500), account_id: accountId,
      /** Case-insensitive substring of the sender's name or address. */
      from: z.string().min(1).max(320).optional(),
      after: epochMs.optional(), before: epochMs.optional(), limit, cursor,
    }),
    result: z.strictObject({ messages: z.array(messageRowSchema), next_cursor: nextCursor }),
  },
  get_thread: {
    input: z.strictObject({
      thread_id: id,
      max_tokens: z.number().int().min(LIMITS.threadTokensMin).max(LIMITS.threadTokensMax).optional(),
      include_quoted: z.boolean().optional(),
    }),
    /** Newest message first. */
    result: z.strictObject({
      thread_id: id, account_id: id,
      messages: z.array(messageRowSchema.extend({
        body: wrappedSchema,
        attachments: z.array(attachmentSchema),
        omitted_attachments: z.number().int(),
      })),
      truncated: z.boolean(), omitted_messages: z.number().int(), omitted_chars: z.number().int(),
    }),
  },
  classify_and_summarize: {
    input: z.strictObject({ message_id: id }),
    result: z.strictObject({
      message_id: id, category: z.enum(CATEGORIES), severity: z.enum(SEVERITIES),
      summary: wrappedSchema, reason: wrappedSchema.nullable(),
      engine: z.enum(['llm', 'rules']), security: securitySchema, stale: z.boolean(),
    }),
  },
  list_rules: {
    input: z.strictObject({}),
    result: z.strictObject({
      version: z.number().int(),
      rules: z.array(z.strictObject({
        id, position: z.number().int(), name: z.string(), enabled: z.boolean(),
        match: ruleMatchSchema, action: ruleActionSchema,
      })),
      preferences: z.array(z.strictObject({ id, text: z.string() })),
    }),
  },
  get_digest: {
    input: z.strictObject({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), account_id: accountId, section: sectionFilter }),
    result: z.strictObject({
      date: z.string(),
      subscriptions: z.array(subscriptionSchema.extend({ messages: z.array(messageRowSchema) })),
    }),
  },
  list_subscriptions: {
    input: z.strictObject({ account_id: accountId, section: sectionFilter, limit, cursor }),
    result: z.strictObject({ subscriptions: z.array(subscriptionSchema), next_cursor: nextCursor }),
  },
  list_digest_sections: {
    input: z.strictObject({ account_id: accountId }),
    /** By position, then id, empty ones included. The counts are those of `list_subscriptions` with the same filter, over all pages. */
    result: z.strictObject({
      sections: z.array(z.strictObject({
        id: sectionIdSchema, title: z.string(), position: z.number().int(),
        subscription_count: z.number().int(), unread_count: z.number().int(),
      })),
      unsorted: z.strictObject({ subscription_count: z.number().int(), unread_count: z.number().int() }),
    }),
  },
} as const;
export type ToolName = keyof typeof TOOL_SCHEMAS;
export const TOOL_NAMES = Object.keys(TOOL_SCHEMAS) as ToolName[];
export type ToolInput<T extends ToolName> = z.input<(typeof TOOL_SCHEMAS)[T]['input']>;
export type ToolResult<T extends ToolName> = z.output<(typeof TOOL_SCHEMAS)[T]['result']>;

/** MCP failures are `isError: true` with this JSON as text. CLI `--json` failures print it to stderr. */
export const errorResultSchema = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string() }),
});
