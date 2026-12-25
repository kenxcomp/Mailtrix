import type { LlmProfile, LlmRequest, MailboxSnapshot, MessageMeta, NotificationPayload, ParsedMessage, SecurityContext, SecuritySignals, AccountConfig, CredentialRef } from './types.ts';
import type { Secret } from './secret.ts';

export interface MailProviderAdapter {
  readonly kind: string;
  connect(account: AccountConfig, credential: Secret, signal: AbortSignal): Promise<MailSession>;
}

/** Read-only by construction: no mutating method exists here. See the session contract in plan section 4. */
export interface MailSession {
  openMailbox(path: string): Promise<MailboxSnapshot>;
  /** Resolves only on a complete answer. An empty array means the server says there are none. */
  searchUids(query: { fromUid: number; toUid?: number; since?: Date }): Promise<number[]>;
  /** May omit rows even on success. */
  fetchMetadata(uids: number[]): Promise<Map<number, MessageMeta>>;
  /** Null when the server answers without the row. */
  fetchSource(uid: number, maxBytes: number): Promise<Uint8Array | null>;
  close(): Promise<void>;
  destroy(): void;
}

export interface CredentialStore {
  set(ref: CredentialRef, secret: Secret): Promise<void>;
  /** Throws `credential_missing` or `credential_unavailable`. */
  get(ref: CredentialRef): Promise<Secret>;
  /** A missing item is success. */
  delete(ref: CredentialRef): Promise<void>;
}

export interface NotifierChannel {
  readonly id: string;
  /** Resolves `unknown` when the outcome cannot be known (timeout). Throws on a definite failure. */
  deliver(notification: NotificationPayload, signal: AbortSignal): Promise<'sent' | 'unknown'>;
}

/** One request, text in and text out. No tools, no conversation. */
export interface LlmClient { complete(request: LlmRequest, signal: AbortSignal): Promise<string> }
export type LlmClientFactory = (profile: LlmProfile, apiKey: Secret | null, http: HttpTransport) => LlmClient;

export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  maxResponseBytes: number;
  /** Connect directly and ignore proxy settings. Set for every loopback destination. */
  direct: boolean;
}
export interface HttpResponse { status: number; headers: Record<string, string>; body: string }
/** Never follows redirects: a 3xx is returned like any other status. */
export type HttpTransport = (request: HttpRequest, signal: AbortSignal) => Promise<HttpResponse>;

export interface SecurityAnalyzer { analyze(message: ParsedMessage, context: SecurityContext): SecuritySignals }

export interface Clock {
  now(): Date;
  /** Resolves after `ms` of this clock's time. Rejects when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** Allowlisted fields only. Never subjects, addresses, bodies, server text or secrets. */
export interface LogFields {
  accountId?: string; mailboxId?: number; messageId?: number; profileId?: string;
  code?: string; count?: number; durationMs?: number; state?: string;
}
export interface Logger { log(level: 'info' | 'warn' | 'error', event: string, fields?: LogFields): void }
