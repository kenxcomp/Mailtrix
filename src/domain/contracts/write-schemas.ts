import { z } from 'zod';
import { CHAT_RESULT_SCHEMAS } from './chat-schemas.ts';
import { AUDIT_EVENTS, ERROR_CODES } from './enums.ts';
import { HUB_RESULT_SCHEMAS } from './hub-schemas.ts';
import { LIMITS } from './limits.ts';
import { wrappedSchema } from './schemas.ts';
import {
  APPROVAL_ACTIONS, APPROVAL_STATES, ATTACHMENT_ORIGINS, ATTACHMENT_STATES, BODY_FORMATS, DRAFT_ENGINES, DRAFT_KINDS, DRAFT_ORIGINS, DRAFT_STATES, DRAFT_TARGETS, OPERATION_STATES,
  RECIPIENT_ORIGINS, REQUEST_ACTORS, SENT_COPY_MODES, WARNING_CODES,
} from './writes.ts';

/* ---------- Stored content of a request: `recipients_json` and `content_json` ---------- */

const epochMs = z.number().int();
/** Plain values here, wrapped ones in an answer. Named for each code in plan 3, section 8.1. */
export const warningSchema = z.strictObject({ code: z.enum(WARNING_CODES), values: z.array(z.string()) });
export type Warning = z.infer<typeof warningSchema>;

/** `To` before `Cc`, without duplicates. */
export const recipientSchema = z.strictObject({ address: z.string().min(3).max(254), field: z.enum(['to', 'cc']), origin: z.enum(RECIPIENT_ORIGINS) });
export type Recipient = z.infer<typeof recipientSchema>;

/** The ids of the tracked labels or folders in which the message was when the user or a rule decided. In none of them, it was moved. */
const places = z.array(z.string().min(1));
export const remoteTargetSchema = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('imap'),
    /** Every one that will be changed, in this order. */
    locations: z.array(z.strictObject({ mailbox: z.string(), uidValidity: z.string(), uid: z.number().int() })),
    /** The stored folder; null for a label and for erasing. */
    destination: z.string().nullable(),
  }),
  z.strictObject({
    provider: z.literal('gmail'), id: z.string(), places,
    /** Whether the message was in the inbox, as Gmail said at the last sync. Not known counts as outside, so that mail in the inbox is then left alone. */
    inbox: z.boolean(),
  }),
  z.strictObject({ provider: z.literal('outlook'), id: z.string(), places }),
]);
export type RemoteTarget = z.infer<typeof remoteTargetSchema>;

/** `yyyy-MM-dd` or `yyyy-MM-dd HH:mm`, local time. */
export const KENOTEX_DATE = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/;
const kenotexDate = z.string().regex(KENOTEX_DATE);

/** One file of a message. The bytes are those with this digest. */
export const attachedFileSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/), filename: z.string().min(1).max(LIMITS.attachmentNameMaxChars), mime_type: z.string().min(3).max(255),
  size: z.number().int().min(0).max(LIMITS.attachmentsMaxBytes), origin: z.enum(ATTACHMENT_ORIGINS),
  /** The place in the stored list of the original, as in `attachments.position`. Null exactly for a local file. */
  source_position: z.number().int().min(0).nullable(),
});
export type AttachedFile = z.infer<typeof attachedFileSchema>;

/** The finished message is a pure function of this, the account's address, the recipients, the subject and the files it names. */
export const messageContentSchema = z.strictObject({
  from: z.string(),
  /** Complete, with a quote or the forwarded original. For `markdown` it is `plainOf(html)`. */
  text: z.string(),
  /** These three are missing in requests and queued saves of Phase 3, and always written since. Missing means plain and without files. */
  body_format: z.enum(BODY_FORMATS).optional(),
  /** Sent as it is here. Null exactly for `plain`. */
  html: z.string().nullable().optional(),
  attachments: z.array(attachedFileSchema).max(LIMITS.attachmentsMax).optional(),
  message_id: z.string(), date: epochMs,
  in_reply_to: z.string().nullable(), references: z.array(z.string()),
  /** Gmail only. */
  thread: z.string().nullable(),
  draft_id: z.string(), draft_revision: z.number().int(), draft_kind: z.enum(DRAFT_KINDS), engine: z.enum(DRAFT_ENGINES), author: z.enum(DRAFT_ORIGINS),
  /** `provider` for Gmail and Outlook. */
  sent_copy: z.enum([...SENT_COPY_MODES, 'provider']),
  /** With `append`: the Sent folder, or null if none is known. */
  sent_folder: z.string().nullable(),
  warnings: z.array(warningSchema),
});
export type MessageContent = z.infer<typeof messageContentSchema>;

const mailAction = {
  target: remoteTargetSchema,
  /** Names of the mailboxes in which the message is, for the preview. */
  mailboxes: z.array(z.string()),
  warnings: z.array(warningSchema),
};
export const kenotexContentSchema = z.strictObject({
  title: z.string().min(1).max(LIMITS.kenotexTitleMaxChars), description: z.string(),
  /** Only for a todo. */
  deadline: kenotexDate.nullable(),
  /** Only for an event, which needs both. All day if they have no time. */
  start: kenotexDate.nullable(), end: kenotexDate.nullable(),
  identity: z.string(),
  /** Null for an event. */
  category: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
  /** That of `kenotex_settings` when the request was made. */
  revision: z.string(),
  warnings: z.array(warningSchema),
});
export type KenotexContent = z.infer<typeof kenotexContentSchema>;

export const APPROVAL_CONTENT_SCHEMAS = {
  send: messageContentSchema, forward: messageContentSchema,
  delete: z.strictObject({ ...mailAction, permanent: z.boolean() }),
  label: z.strictObject({ ...mailAction, label: z.string() }),
  archive: z.strictObject(mailAction), quarantine: z.strictObject(mailAction),
  /** IMAP only. The folder is `target.destination`. */
  move: z.strictObject(mailAction),
  kenotex_todo: kenotexContentSchema, kenotex_event: kenotexContentSchema,
} as const satisfies Record<(typeof APPROVAL_ACTIONS)[number], z.ZodType>;

/* ---------- Answers of a model ---------- */

export const draftAnswerSchema = z.strictObject({ body: z.string().min(1).max(LIMITS.draftModelMaxChars) });
export const kenotexAnswerSchema = z.strictObject({
  kind: z.enum(['todo', 'event']), title: z.string().min(1).max(LIMITS.kenotexTitleMaxChars),
  deadline: kenotexDate.nullable(), start: kenotexDate.nullable(), end: kenotexDate.nullable(),
});

/* ---------- MCP with --write-requests, and CLI --json ---------- */

const id = z.string().min(1).max(64);
const limit = z.number().int().min(1).max(LIMITS.listLimitMax).optional();
const cursor = z.string().max(500).optional();
const nextCursor = z.string().nullable();
const wrappedWarnings = z.array(z.strictObject({ code: z.enum(WARNING_CODES), values: z.array(wrappedSchema) }));
const address = z.string().min(1).max(320);

export const draftRowSchema = z.strictObject({
  id, account_id: id, kind: z.enum(DRAFT_KINDS), message_id: id.nullable(), state: z.enum(DRAFT_STATES), revision: z.number().int(),
  to: z.array(wrappedSchema), cc: z.array(wrappedSchema), subject: wrappedSchema,
  engine: z.enum(DRAFT_ENGINES).nullable(), fallback_reason: z.string().nullable(), created_by: z.enum(DRAFT_ORIGINS),
  save_to: z.enum(DRAFT_TARGETS),
  /** State of the newest save at the provider, null if there was none. */
  save_state: z.enum(OPERATION_STATES).nullable(),
  body_format: z.enum(BODY_FORMATS), attachments_state: z.enum(ATTACHMENT_STATES),
  /** Why the attachments of the original could not be fetched. Null unless the state is `failed`. */
  attachments_error: z.enum(ERROR_CODES).nullable(),
  /** In the order in which they are sent. */
  attachments: z.array(z.strictObject({ name: wrappedSchema, type: wrappedSchema, size: z.number().int(), sha256: z.string() })),
  warnings: wrappedWarnings, created_at: epochMs, updated_at: epochMs,
});
export const draftSchema = draftRowSchema.extend({
  /** Complete, as it would be sent. Null while the draft is `generating`. */
  body: wrappedSchema.nullable(),
});
/** The answer to every request. The user has to approve it before anything happens. */
export const requestReceiptSchema = z.strictObject({ approval_id: id, state: z.literal('pending'), expires_at: epochMs, warnings: wrappedWarnings });

export const approvalRowSchema = z.strictObject({
  id, account_id: id, action: z.enum(APPROVAL_ACTIONS), actor: z.enum(REQUEST_ACTORS), state: z.enum(APPROVAL_STATES),
  /** Of the operation, null until it has ended. */
  outcome: z.string().nullable(),
  message_id: id.nullable(), draft_id: id.nullable(), subject: wrappedSchema.nullable(), recipient_count: z.number().int(),
  warnings: wrappedWarnings, created_at: epochMs, expires_at: epochMs, decided_at: epochMs.nullable(),
});

/** Tool name -> input and result, like TOOL_SCHEMAS. Only served with `--write-requests`. None of them executes anything. */
export const WRITE_TOOL_SCHEMAS = {
  create_draft: {
    input: z.strictObject({
      account_id: id, kind: z.enum(DRAFT_KINDS),
      /** Required, except for `new`. */
      message_id: id.optional(),
      to: z.array(address).max(LIMITS.recipientsMax).optional(), cc: z.array(address).max(LIMITS.recipientsMax).optional(), subject: z.string().max(998).optional(),
      /** The finished text. Exactly one of `body` and `intent`; a forward may have neither. Size limits: plan 3, section 6.3. */
      body: z.string().optional(),
      /** Notes to be written out. */
      intent: z.string().optional(),
      include_quote: z.boolean().optional(), save_to: z.enum(DRAFT_TARGETS).optional(),
      body_format: z.enum(BODY_FORMATS).optional(),
      /** Only for a forward: attachments of the original, all or by their place in it, counted from 1. Mailtrix fetches them later. */
      attach_original: z.union([z.literal('all'), z.array(z.number().int().min(1).max(1000)).min(1).max(LIMITS.attachmentsMax)]).optional(),
    }),
    result: draftSchema,
  },
  get_draft: { input: z.strictObject({ draft_id: id }), result: draftSchema },
  /** Newest first, without discarded ones. */
  list_drafts: {
    input: z.strictObject({ account_id: id.optional(), limit, cursor }),
    result: z.strictObject({ drafts: z.array(draftRowSchema), next_cursor: nextCursor }),
  },
  send_draft: { input: z.strictObject({ draft_id: id }), result: requestReceiptSchema },
  delete_email: { input: z.strictObject({ message_id: id, permanent: z.boolean().optional() }), result: requestReceiptSchema },
  apply_label: { input: z.strictObject({ message_id: id, label: z.string().min(1).max(LIMITS.ruleTextMaxChars) }), result: requestReceiptSchema },
  archive_email: { input: z.strictObject({ message_id: id }), result: requestReceiptSchema },
  quarantine_email: { input: z.strictObject({ message_id: id }), result: requestReceiptSchema },
  propose_kenotex_item: {
    input: z.strictObject({
      message_id: id, kind: z.enum(['todo', 'event']).optional(), title: z.string().min(1).max(1000).optional(),
      deadline: kenotexDate.optional(), start: kenotexDate.optional(), end: kenotexDate.optional(),
    }),
    result: requestReceiptSchema,
  },
  /** Newest first. Only `pending` and `running` ones unless `all` is set. */
  list_approvals: {
    input: z.strictObject({ account_id: id.optional(), all: z.boolean().optional(), limit, cursor }),
    result: z.strictObject({ approvals: z.array(approvalRowSchema), next_cursor: nextCursor }),
  },
} as const;
export type WriteToolName = keyof typeof WRITE_TOOL_SCHEMAS;
export const WRITE_TOOL_NAMES = Object.keys(WRITE_TOOL_SCHEMAS) as WriteToolName[];
/** Tools of the write server that add nothing. */
export const READING_WRITE_TOOLS = ['get_draft', 'list_drafts', 'list_approvals'] as const satisfies readonly WriteToolName[];
export type WriteToolInput<T extends WriteToolName> = z.input<(typeof WRITE_TOOL_SCHEMAS)[T]['input']>;
export type WriteToolResult<T extends WriteToolName> = z.output<(typeof WRITE_TOOL_SCHEMAS)[T]['result']>;

/** `--json` of commands that have no tool. */
export const CLI_RESULT_SCHEMAS = {
  /** `preview` is the text of the human output. The first characters of `payload_sha256` are what the user types. */
  'approval show': approvalRowSchema.extend({
    payload_sha256: z.string(), preview: wrappedSchema,
    /** Only with `--html`. Null for a message without an HTML part and for every other request. */
    html: wrappedSchema.nullable().optional(),
  }),
  /** Only for an operation that is `done`. Any other end is an error with its code, or `outcome_unknown`. */
  'approval approve': z.strictObject({ ok: z.literal(true), id, outcome: z.string(), refused_recipients: z.array(wrappedSchema), sent_copy: z.enum(['provider', 'stored', 'failed']).nullable() }),
  /** Newest first. */
  'audit list': z.strictObject({
    entries: z.array(z.strictObject({
      id, at: epochMs, actor: z.string(), event: z.enum(AUDIT_EVENTS), account_id: id.nullable(), message_id: id.nullable(), approval_id: id.nullable(),
      outcome: z.string().nullable(), detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    })),
    next_cursor: nextCursor,
  }),
  'audit verify': z.strictObject({
    ok: z.boolean(),
    /** The last row that a hash covers. */
    covered_through: id.nullable(),
    /** Newer rows, for example of a process of the previous version. The next new row covers them. */
    uncovered: z.number().int(),
    /** The first row whose hash does not fit, null if all fit. */
    broken_at: id.nullable(),
  }),
  'kenotex status': z.strictObject({
    enabled: z.boolean(), identity: z.string().nullable(), category: z.strictObject({ id: z.string(), name: z.string() }).nullable(), accounts: z.array(id),
  }),
  'kenotex categories': z.strictObject({ categories: z.array(z.strictObject({ id: z.string(), name: z.string() })) }),
  ...HUB_RESULT_SCHEMAS, ...CHAT_RESULT_SCHEMAS,
} as const;
export type CliResultName = keyof typeof CLI_RESULT_SCHEMAS;
export type CliResultOf<T extends CliResultName> = z.output<(typeof CLI_RESULT_SCHEMAS)[T]>;
