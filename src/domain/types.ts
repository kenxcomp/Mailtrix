import type {
  Category, ChannelContent, ChannelKind, ChannelSeverity, EgressPolicy, ErrorCode, FallbackReason, LlmProviderKind,
  OAuthProviderKind, ParseStatus, Priority, SecurityLevel, Severity, SignalCode, TlsMode,
} from './contracts/enums.ts';
import type { LIMITS } from './contracts/limits.ts';
import type { SentCopyMode, SpecialFolder, Threat, WritePolicy } from './contracts/writes.ts';
import type { PromptText, UntrustedText } from './text.ts';

/** Random UUID naming one Keychain item. */
export type CredentialRef = string;

interface AccountBase {
  id: string;
  generation: string;
  credentialRef: CredentialRef;
  label: string;
  address: string;
  pollSeconds: number;
  trustedAuthservIds: string[];
  egressPolicy: EgressPolicy;
  llmProfileId: string | null;
  enabled: boolean;
}
export interface ImapAccountConfig extends AccountBase {
  provider: 'imap';
  host: string;
  port: number;
  tlsMode: TlsMode;
  trustedCertPem: string | null;
  username: string;
}
export interface OAuthAccountConfig extends AccountBase {
  provider: OAuthProviderKind;
  clientId: string;
  /** Set exactly for `outlook`. */
  tenant: string | null;
  /** The Gmail address or the id of the Outlook inbox folder. A login for another mailbox is refused. */
  remoteIdentity: string | null;
}
export type AccountConfig = ImapAccountConfig | OAuthAccountConfig;

export interface SmtpConfig {
  host: string; port: number; tlsMode: TlsMode; username: string; trustedCertPem: string | null; sentCopy: SentCopyMode;
}
/** `origin`: named by the server's special-use flags, or set by the user. */
export type SpecialFolders = Partial<Record<SpecialFolder, { path: string; origin: 'server' | 'user' }>>;
/** What an account may change and how. Kept apart from `AccountConfig`, so a sync worker never holds it. */
export interface WriteSettings {
  policy: WritePolicy;
  /** The highest policy whose scopes the user agreed to. Always `read_only` for `imap`. */
  grantedPolicy: WritePolicy;
  /** What the user stored, `imap` only. Null also for an account that uses `ICLOUD_SMTP_PRESET`. */
  smtp: SmtpConfig | null;
  folders: SpecialFolders;
}

export interface LlmProfile {
  id: string;
  generation: string;
  credentialRef: CredentialRef | null;
  provider: LlmProviderKind;
  baseUrl: string;
  model: string;
  runsLocally: boolean;
  dailyLimit: number;
}

export interface MailboxSnapshot { uidValidity: string; uidNext: number; exists: number }
/** The current state of one message at a provider with a change feed. */
export interface FeedState {
  threadId: string | null;
  receivedAt: Date;
  size: number | null;
  seen: boolean;
  flagged: boolean;
  /** Labels or folder it is in. Empty for drafts and, with Gmail, for spam and trash. */
  mailboxIds: string[];
  /** Whether it is in the inbox, also when that is not synced. Null where the folder says everything (Outlook). */
  inInbox: boolean | null;
}
/** `state` only in a listing, for a complete item. Otherwise the id is a hint and the engine asks for the state. */
export interface FeedItem { id: string; state: FeedState | null }

/** Not secret: everything secret is in the Keychain bundle of `credentialRef`. */
export interface ChannelSettings {
  chatId?: string;
  topicId?: number;
  /** Host name for display. */
  displayHost?: string;
  allowLocalNetwork?: boolean;
}
export interface ChannelConfig {
  id: string;
  kind: ChannelKind;
  /** Null exactly for `native`. */
  credentialRef: CredentialRef | null;
  enabled: boolean;
  minSeverity: ChannelSeverity;
  content: ChannelContent;
  /** Null means all accounts, an empty list none. */
  accountIds: string[] | null;
  settings: ChannelSettings;
}

export interface DigestSection { id: string; title: string; position: number }

export interface MessageMeta { uid: number; size: number; receivedAt: Date; seen: boolean; flagged: boolean }

export interface ParsedAttachment {
  /** Sanitized. `rawFilename` keeps the original for signal extraction and is never stored. */
  filename: UntrustedText | null;
  rawFilename: string | null;
  mimeType: UntrustedText | null;
  size: number | null;
}
export interface ParsedLink { href: string; text: string }
export interface AuthenticationResultsHeader { authservId: string; results: { method: string; result: string }[] }

/** Output of the parse worker. All strings are sanitized except where noted. */
export interface ParsedMessage {
  status: ParseStatus;
  messageIdHeader: string | null;
  /** References first to last, then In-Reply-To. Deduplicated, at most 64. */
  references: string[];
  subject: UntrustedText;
  fromName: UntrustedText | null;
  fromAddress: UntrustedText | null;
  replyToAddress: UntrustedText | null;
  to: UntrustedText[];
  cc: UntrustedText[];
  sentAt: Date | null;
  bodyText: UntrustedText;
  bodyMain: UntrustedText;
  hiddenTextRemoved: boolean;
  /** `none`: complete. `attachments`: cut provably inside an attachment. `content`: anything else. */
  unchecked: 'none' | 'attachments' | 'content';
  links: ParsedLink[];
  attachments: ParsedAttachment[];
  /** Topmost first, unverified. */
  authenticationResults: AuthenticationResultsHeader[];
  list: { key: UntrustedText; displayName: UntrustedText | null; hasUnsubscribe: boolean } | null;
  isBulk: boolean;
  /** From the priority headers (plan 2, section 8). Null without a known value. */
  priority: Priority | null;
}

export interface SecurityContext { trustedAuthservIds: string[] }
export interface SecuritySignals {
  level: SecurityLevel;
  codes: SignalCode[];
  /** Results from a trusted authserv-id. Display only: never lowers a level, never sent to a model. */
  verifiedAuthentication: { method: string; result: string }[];
  /** Only for level `high`. Missing in signals stored before Phase 3 and from an analyzer that does not tell. */
  threat?: Threat | null;
}

export interface TriageDecision {
  engine: 'llm' | 'rules';
  category: Category;
  severity: Severity;
  mute: boolean;
  /** True when a user rule set `urgent`. */
  stormExempt: boolean;
  summary: UntrustedText;
  reason: UntrustedText | null;
  fallbackReason: FallbackReason | null;
}

/** What a model sees. Built only from wrapped text. `body` is absent under `cloud_metadata`. */
export interface LlmRequest {
  system: string;
  user: PromptText;
  maxOutputTokens: number;
}

export interface NotificationPayload {
  id: string;
  kind: 'message' | 'storm' | 'system' | 'report';
  severity: Severity;
  /** Sanitized, single line, length-limited. */
  title: string;
  /** The same, except that a `report` for an outbound channel has several lines. */
  body: string;
  sound: boolean;
  /** Null only for `channel test` and for a `report`. */
  accountId: string | null;
  accountLabel: string | null;
  /** When the notification was created, not when it is sent. */
  createdAt: Date;
}

export interface AccountCycleReport { accountId: string; ok: boolean; errorCode: ErrorCode | null; stored: number }

/** Limits a test may shorten. Real timers apply to I/O limits; `Clock` applies to everything scheduled. */
export type EngineTimings = Partial<Record<
  'connectTimeoutMs' | 'greetingTimeoutMs' | 'socketIdleTimeoutMs' | 'parseTimeoutMs' | 'llmTimeoutMs'
  | 'llmTotalMs' | 'notifyTimeoutMs' | 'channelTimeoutMs' | 'cycleDeadlineMs' | 'shutdownMs' | 'accountReloadMs'
  | 'operationTimeoutMs' | 'quarantineAttemptMs' | 'kenotexTimeoutMs' | 'chatPollMs' | 'chatTurnMs' | 'chatEventAnswerMs'
  & keyof typeof LIMITS, number>>;
