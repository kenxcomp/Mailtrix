import type {
  Category, EgressPolicy, ErrorCode, FallbackReason, LlmProviderKind, ParseStatus, SecurityLevel,
  Severity, SignalCode, TlsMode,
} from './contracts/enums.ts';
import type { LIMITS } from './contracts/limits.ts';
import type { PromptText, UntrustedText } from './text.ts';

/** Random UUID naming one Keychain item. */
export type CredentialRef = string;

export interface AccountConfig {
  id: string;
  generation: string;
  credentialRef: CredentialRef;
  label: string;
  provider: 'imap';
  address: string;
  host: string;
  port: number;
  tlsMode: TlsMode;
  trustedCertPem: string | null;
  username: string;
  pollSeconds: number;
  trustedAuthservIds: string[];
  egressPolicy: EgressPolicy;
  llmProfileId: string | null;
  enabled: boolean;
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
}

export interface SecurityContext { trustedAuthservIds: string[] }
export interface SecuritySignals {
  level: SecurityLevel;
  codes: SignalCode[];
  /** Results from a trusted authserv-id. Display only: never lowers a level, never sent to a model. */
  verifiedAuthentication: { method: string; result: string }[];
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
  kind: 'message' | 'storm' | 'system';
  severity: Severity;
  /** Sanitized, single line, length-limited. */
  title: string;
  body: string;
  sound: boolean;
}

export interface AccountCycleReport { accountId: string; ok: boolean; errorCode: ErrorCode | null; stored: number }

/** Limits a test may shorten. Real timers apply to I/O limits; `Clock` applies to everything scheduled. */
export type EngineTimings = Partial<Record<
  'connectTimeoutMs' | 'greetingTimeoutMs' | 'socketIdleTimeoutMs' | 'parseTimeoutMs' | 'llmTimeoutMs'
  | 'llmTotalMs' | 'notifyTimeoutMs' | 'cycleDeadlineMs' | 'shutdownMs' | 'accountReloadMs'
  & keyof typeof LIMITS, number>>;
