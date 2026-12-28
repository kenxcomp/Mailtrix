/** Frozen vocabulary (plan sections 6 and 8). Implementation and tests import it; neither redefines it. */

export const CATEGORIES = [
  'personal', 'work', 'transactional', 'security_alert', 'newsletter',
  'promotion', 'social', 'spam_suspect', 'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Ordered from least to most severe. */
export const SEVERITIES = ['low', 'normal', 'important', 'urgent'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Ordered from least to most dangerous. */
export const SECURITY_LEVELS = ['none', 'suspicious', 'high'] as const;
export type SecurityLevel = (typeof SECURITY_LEVELS)[number];

/** Signal code -> level it contributes. `auth_fail` with `link_mismatch` or `display_name_spoof` is `high`. */
export const SIGNAL_LEVELS = {
  auth_fail: 'suspicious',
  auth_unverified: 'none',
  link_mismatch: 'suspicious',
  link_ip_host: 'suspicious',
  link_credentials: 'suspicious',
  link_scheme: 'suspicious',
  link_homograph: 'suspicious',
  reply_to_mismatch: 'none',
  display_name_spoof: 'suspicious',
  attachment_dangerous: 'high',
  attachment_disguised: 'high',
  attachment_macro: 'suspicious',
  hidden_text: 'suspicious',
  content_unchecked: 'suspicious',
  attachments_unchecked: 'none',
} as const satisfies Record<string, SecurityLevel>;
export type SignalCode = keyof typeof SIGNAL_LEVELS;
export const SIGNAL_CODES = Object.keys(SIGNAL_LEVELS) as SignalCode[];

export const ERROR_CODES = [
  'network_error', 'timeout', 'tls_error', 'tls_untrusted_certificate', 'starttls_unavailable',
  'protocol_error', 'auth_failed', 'auth_temporarily_refused', 'mailbox_missing', 'conflict',
  'credential_missing', 'credential_unavailable', 'credential_too_large', 'llm_unavailable',
  'llm_invalid_output', 'llm_daily_limit', 'egress_denied', 'schema_not_ready', 'schema_too_new',
  'daemon_running', 'not_found', 'invalid_input', 'unsafe_home', 'not_implemented',
  /** `cursor_expired` is internal: it never becomes the error of an account. */
  'rate_limited', 'cursor_expired', 'oauth_failed', 'oauth_scope_missing', 'channel_rejected',
  'write_not_allowed', 'approval_invalid', 'unsupported', 'outcome_unknown', 'send_rejected', 'kenotex_unavailable',
  /** The message is larger than the provider or Mailtrix allows. A stored file or the attachment of an original is missing or not what it was. */
  'message_too_large', 'attachment_unavailable',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const EGRESS_POLICIES = ['local_only', 'cloud_metadata', 'cloud_full'] as const;
export type EgressPolicy = (typeof EGRESS_POLICIES)[number];

export const LLM_PROVIDERS = ['openai-compatible', 'anthropic', 'gemini', 'ollama'] as const;
export type LlmProviderKind = (typeof LLM_PROVIDERS)[number];

export const MAIL_PROVIDERS = ['imap', 'gmail', 'outlook'] as const;
export type MailProviderKind = (typeof MAIL_PROVIDERS)[number];
export type OAuthProviderKind = Exclude<MailProviderKind, 'imap'>;

export const TLS_MODES = ['tls', 'starttls'] as const;
export type TlsMode = (typeof TLS_MODES)[number];

export const ACCOUNT_STATES = [
  'ok', 'backoff', 'auth_failed', 'credential_missing', 'credential_unavailable',
] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

/** The sender's claim from a header. Untrusted: only a user rule may act on it. */
export const PRIORITIES = ['high', 'normal', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const CHANNEL_KINDS = ['native', 'webhook', 'telegram', 'feishu'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];
export type OutboundChannelKind = Exclude<ChannelKind, 'native'>;
/** `minimal`: no text from mail. `metadata`: sender and subject. `full`: also the summary. */
export const CHANNEL_CONTENTS = ['minimal', 'metadata', 'full'] as const;
export type ChannelContent = (typeof CHANNEL_CONTENTS)[number];
export const CHANNEL_SEVERITIES = ['important', 'urgent'] as const;
export type ChannelSeverity = (typeof CHANNEL_SEVERITIES)[number];

export const PARSE_STATUSES = ['ok', 'partial', 'failed'] as const;
export type ParseStatus = (typeof PARSE_STATUSES)[number];

export const SUPPRESSION_REASONS = [
  'muted', 'already_read', 'not_visible', 'thread_cooldown', 'storm', 'obsolete',
  /** The user's standing instructions, as a model applied them. */
  'instructions',
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

/** `notifications.reason` when `state` is `failed`. */
export const NOTIFICATION_FAILURE_REASONS = ['delivery_failed', 'crash_exhausted', 'channel_rejected', 'credential_missing'] as const;
export type NotificationFailureReason = (typeof NOTIFICATION_FAILURE_REASONS)[number];

/** Why a message that could have used a model was triaged by rules. Null when no model is assigned. */
export const FALLBACK_REASONS = [
  'backfill', 'egress_denied', 'llm_unavailable', 'llm_invalid_output', 'llm_daily_limit',
  'llm_paused', 'credential_missing', 'credential_unavailable', 'repeated_crash',
] as const;
export type FallbackReason = (typeof FALLBACK_REASONS)[number];

/** Events of plan 3. `detail_json` holds ids, codes, counts and hashes, never an address or text of a mail. */
export const WRITE_AUDIT_EVENTS = [
  'account.write_policy_changed', 'account.smtp_changed', 'account.folder_changed',
  'draft.created', 'draft.changed', 'draft.discarded',
  'request.refused', 'approval.requested', 'approval.approved', 'approval.rejected', 'approval.refused',
  'operation.queued', 'operation.started', 'operation.finished', 'operation.refused',
  'kenotex.changed',
] as const;
/** Events of plan 4A. No text, name of a file or prompt is in them. */
export const HUB_AUDIT_EVENTS = [
  'instructions.changed', 'schedule.changed', 'schedule.finished', 'draft.attached',
  /** As `operation.started`, before the first request of an upload that still sends nothing. */
  'operation.prepared',
] as const;
/** Events of plan 4B. Ids, kinds, counts and hashes only: no text, address, id of a user or chat, name of a file or code. */
export const CHAT_AUDIT_EVENTS = [
  'chat.added', 'chat.changed', 'chat.removed', 'chat.denied', 'chat.request',
  'confirmation.shown', 'confirmation.accepted', 'confirmation.refused', 'confirmation.ended', 'confirmation.finished',
  'message.categorized',
] as const;
export const AUDIT_EVENTS = [
  'account.added', 'account.removed', 'account.resumed', 'account.egress_changed',
  'credential.stored', 'credential.deleted',
  'rulebook.changed', 'llm_profile.added', 'llm_profile.removed', 'llm_profile.assigned',
  'llm.request',
  'account.reauthorized', 'credential.refreshed',
  'channel.added', 'channel.changed', 'channel.removed', 'channel.request', 'digest.changed',
  ...WRITE_AUDIT_EVENTS, ...HUB_AUDIT_EVENTS, ...CHAT_AUDIT_EVENTS,
] as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/** The only IMAP commands a sync session or `account test` may send. Body access only as BODY.PEEK. */
export const IMAP_COMMAND_ALLOWLIST = [
  'CAPABILITY', 'ID', 'NOOP', 'STARTTLS', 'LOGIN', 'AUTHENTICATE', 'ENABLE', 'NAMESPACE',
  'LIST', 'LSUB', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'LOGOUT',
] as const;

/** What a write connection may send in addition (plan 3, section 8). Never a plain `EXPUNGE` or `CLOSE`: both erase mail that others marked. */
export const IMAP_WRITE_COMMANDS = ['SELECT', 'UID MOVE', 'UID COPY', 'UID STORE', 'UID EXPUNGE', 'APPEND'] as const;

export const EXIT_CODES = {
  ok: 0, unexpected: 1, usage: 2, not_found: 3, daemon_running: 4, account_failed: 5,
} as const;
