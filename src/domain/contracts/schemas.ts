import { z } from 'zod';
import {
  ACCOUNT_STATES, CATEGORIES, SECURITY_LEVELS, SEVERITIES, SIGNAL_CODES, type SignalCode,
} from './enums.ts';
import { LIMITS } from './limits.ts';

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
}).refine((m) => Object.values(m).some((v) => v !== undefined), 'at least one condition is required');
export type RuleMatch = z.infer<typeof ruleMatchSchema>;

export const ruleActionSchema = z.strictObject({
  category: z.enum(CATEGORIES).optional(),
  severity: z.enum(SEVERITIES).optional(),
  /** Suppresses the notification only. */
  mute: z.literal(true).optional(),
}).refine((a) => Object.values(a).some((v) => v !== undefined), 'at least one action is required');
export type RuleAction = z.infer<typeof ruleActionSchema>;

/* ---------- Model answer ---------- */

export const modelAnswerSchema = z.strictObject({
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  summary: z.string().max(LIMITS.modelSummaryMaxChars),
  reason: z.string().max(LIMITS.modelReasonMaxChars),
});
export type ModelAnswer = z.infer<typeof modelAnswerSchema>;

/* ---------- MCP and CLI --json ---------- */

/** A string from mail, a mail server or a model. Angle brackets never survive inside the boundary. */
export const wrappedSchema = z.string().regex(/^<untrusted_email>[^<>]*<\/untrusted_email>$/u);

const id = z.string().min(1).max(64);
const epochMs = z.number().int();
const signalCode = z.enum(SIGNAL_CODES as [SignalCode, ...SignalCode[]]);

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

export const subscriptionSchema = z.strictObject({
  id, account_id: id,
  list_key: wrappedSchema,
  display_name: wrappedSchema.nullable(),
  sender_address: wrappedSchema.nullable(),
  has_unsubscribe: z.boolean(),
  message_count: z.number().int(),
  first_seen_at: epochMs, last_seen_at: epochMs,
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
    input: z.strictObject({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), account_id: accountId }),
    result: z.strictObject({
      date: z.string(),
      subscriptions: z.array(subscriptionSchema.extend({ messages: z.array(messageRowSchema) })),
    }),
  },
  list_subscriptions: {
    input: z.strictObject({ account_id: accountId, limit, cursor }),
    result: z.strictObject({ subscriptions: z.array(subscriptionSchema), next_cursor: nextCursor }),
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
