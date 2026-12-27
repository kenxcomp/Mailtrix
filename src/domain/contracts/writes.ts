import type { LIMITS } from './limits.ts';

/** Frozen vocabulary of the write side (plan 3, section 8). Implementation and tests import it; neither redefines it. */

/** Each level includes the ones before it. */
export const WRITE_POLICIES = ['read_only', 'drafts_only', 'triage_actions', 'gated_send'] as const;
export type WritePolicy = (typeof WRITE_POLICIES)[number];

/** What a request can ask for. */
export const APPROVAL_ACTIONS = ['send', 'forward', 'delete', 'label', 'archive', 'quarantine', 'move', 'kenotex_todo', 'kenotex_event'] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];
export const OPERATION_KINDS = [...APPROVAL_ACTIONS, 'save_draft'] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/** Null: no policy, but the account must be enabled for Kenotex. */
export const NEEDED_POLICY = {
  save_draft: 'drafts_only', label: 'triage_actions', archive: 'triage_actions', quarantine: 'triage_actions', move: 'triage_actions',
  send: 'gated_send', forward: 'gated_send', delete: 'gated_send', kenotex_todo: null, kenotex_event: null,
} as const satisfies Record<OperationKind, WritePolicy | null>;

/** How long a request is valid. */
export const APPROVAL_VALIDITY = {
  send: 'approvalMs', forward: 'approvalMs', delete: 'approvalMs',
  label: 'approvalLongMs', archive: 'approvalLongMs', quarantine: 'approvalLongMs', move: 'approvalLongMs', kenotex_todo: 'approvalLongMs', kenotex_event: 'approvalLongMs',
} as const satisfies Record<ApprovalAction, keyof typeof LIMITS>;

export const policyCovers = (policy: WritePolicy, needed: WritePolicy | null): boolean =>
  needed === null || WRITE_POLICIES.indexOf(policy) >= WRITE_POLICIES.indexOf(needed);

export const REQUEST_ACTORS = ['cli', 'mcp', 'daemon', 'chat'] as const;
export type RequestActor = (typeof REQUEST_ACTORS)[number];

export const DRAFT_KINDS = ['reply', 'reply_all', 'forward', 'new'] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];
export const DRAFT_STATES = ['generating', 'ready', 'discarded'] as const;
export type DraftState = (typeof DRAFT_STATES)[number];
/** `chat` is stored as `cli` with `drafts.via_chat`. */
export const DRAFT_ORIGINS = ['cli', 'mcp', 'rule', 'chat'] as const;
export type DraftOrigin = (typeof DRAFT_ORIGINS)[number];
export const DRAFT_TARGETS = ['local', 'provider'] as const;
export type DraftTarget = (typeof DRAFT_TARGETS)[number];
/** `given`: the text of the user or agent. `template`: the notes, because no model wrote them out. */
export const DRAFT_ENGINES = ['given', 'llm', 'template'] as const;
export type DraftEngine = (typeof DRAFT_ENGINES)[number];

/** `markdown`: the own text of the draft is Markdown, and the message gets an HTML part. */
export const BODY_FORMATS = ['plain', 'markdown'] as const;
export type BodyFormat = (typeof BODY_FORMATS)[number];
/** `wanted`: the daemon still has to fetch the attachments of the original. `ready`: every one of the draft is stored. */
export const ATTACHMENT_STATES = ['none', 'wanted', 'ready', 'failed'] as const;
export type AttachmentState = (typeof ATTACHMENT_STATES)[number];
/** `file`: a local file that the user named. `original`: part of the message that is forwarded. */
export const ATTACHMENT_ORIGINS = ['file', 'original'] as const;
export type AttachmentOrigin = (typeof ATTACHMENT_ORIGINS)[number];

export const OPERATION_STATES = ['pending', 'running', 'done', 'failed', 'unknown'] as const;
export type OperationState = (typeof OPERATION_STATES)[number];
/** What `approval list` and `list_approvals` show: the operation's state once there is one. */
export const APPROVAL_STATES = ['pending', 'expired', 'rejected', 'running', 'done', 'failed', 'unknown'] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/** `operations.outcome` and `audit_log.outcome`: one of these or `failed:<error code>`. */
export const OPERATION_OUTCOMES = {
  done: 'done', already_done: 'done', gone: 'failed', needs_approval: 'failed', unknown: 'unknown', partial: 'unknown',
} as const satisfies Record<string, OperationState>;
export type OperationOutcome = keyof typeof OPERATION_OUTCOMES | `failed:${string}`;

/** Why a request cannot be approved: the `refusal` of an `approval_invalid` error, and the outcome of `approval.refused`. */
export const APPROVAL_REFUSALS = [
  'not_pending', 'expired', 'altered', 'policy', 'settings', 'wrong_code',
  /** A stored file is missing or not the one that was named. */
  'attachment',
  /** The confirmation in the chat does not cover the request, or does not hold any more. */
  'confirmation',
] as const;
export type ApprovalRefusal = (typeof APPROVAL_REFUSALS)[number];

/** Who chose a recipient. `sender`: of the original. `original`: in its To or Cc. */
export const RECIPIENT_ORIGINS = ['sender', 'original', 'user', 'agent', 'rule'] as const;
export type RecipientOrigin = (typeof RECIPIENT_ORIGINS)[number];

/** In the order in which a preview shows them. `values` of a warning are named in plan 3, section 8.1, and plan 4A, section 8.1. */
export const WARNING_CODES = [
  'reply_to_mismatch', 'reply_to_unknown', 'address_skipped', 'new_recipient', 'external_domain', 'lookalike_address',
  'risky_source', 'agent_text', 'model_text', 'raw_notes', 'new_links', 'attachments_omitted',
  'misleading_link', 'attachment_dangerous', 'attachment_disguised', 'attachment_macro',
] as const;
export type WarningCode = (typeof WARNING_CODES)[number];

export const THREATS = ['malware', 'phishing'] as const;
export type Threat = (typeof THREATS)[number];

export const NOTICE_TOPICS = ['quarantined', 'quarantine_failed', 'approval_waiting'] as const;
export type NoticeTopic = (typeof NOTICE_TOPICS)[number];

export const SPECIAL_FOLDERS = ['archive', 'junk', 'trash', 'drafts', 'sent'] as const;
export type SpecialFolder = (typeof SPECIAL_FOLDERS)[number];
export const SPECIAL_USE = { archive: '\\Archive', junk: '\\Junk', trash: '\\Trash', drafts: '\\Drafts', sent: '\\Sent' } as const satisfies Record<SpecialFolder, string>;

export const SENT_COPY_MODES = ['append', 'server'] as const;
/** Who stores the copy in Sent: Mailtrix or the mail server. */
export type SentCopyMode = (typeof SENT_COPY_MODES)[number];
export const DEFAULT_SMTP_PORTS = { tls: 465, starttls: 587 } as const;

/** An IMAP label is a keyword. */
export const KEYWORD = /^[A-Za-z0-9_.-]{1,64}$/;

export const LLM_PURPOSES = ['triage', 'draft', 'kenotex', 'schedule', 'chat'] as const;
export type LlmPurpose = (typeof LLM_PURPOSES)[number];

/** Why the notes of a draft were not written out by a model. */
export const DRAFT_FALLBACK_REASONS = [
  'no_model', 'egress_denied', 'llm_unavailable', 'llm_invalid_output', 'llm_daily_limit', 'llm_paused',
  'credential_missing', 'credential_unavailable', 'repeated_crash',
] as const;
export type DraftFallbackReason = (typeof DRAFT_FALLBACK_REASONS)[number];

/** Keys that keep an operation from being made twice. `contentKey` is that of the message. */
export const dedupKey = {
  rule: (kind: OperationKind, messageId: number) => `rule:${kind}:${messageId}`,
  save: (draftId: string, revision: number) => `save:${draftId}:${revision}`,
  kenotex: (kind: 'kenotex_todo' | 'kenotex_event', contentKey: string) => `kenotex:${kind}:${contentKey}`,
} as const;

/** A complete answer of Gmail or Graph with one of these certainly changed nothing. */
export const CERTAIN_REFUSALS: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 409, 410, 412, 413, 415, 422, 429]);

/** Everyone can have an address there, so the same domain says nothing about a recipient. */
export const SHARED_MAIL_DOMAINS: ReadonlySet<string> = new Set((
  'gmail.com googlemail.com outlook.com hotmail.com live.com msn.com icloud.com me.com mac.com yahoo.com ymail.com aol.com proton.me '
  + 'protonmail.com gmx.com gmx.de gmx.net web.de mail.com mail.ru yandex.com yandex.ru zoho.com fastmail.com qq.com foxmail.com '
  + '163.com 126.com yeah.net sina.com').split(' '));
