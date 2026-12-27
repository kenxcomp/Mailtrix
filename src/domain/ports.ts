import type {
  AccountConfig, CredentialRef, FeedItem, FeedState, ImapAccountConfig, LlmProfile, LlmRequest, MailboxSnapshot, MessageMeta, NotificationPayload,
  OAuthAccountConfig, ParsedMessage, SecurityContext, SecuritySignals, WriteSettings,
} from './types.ts';
import type { OAuthProviderKind } from './contracts/enums.ts';
import type { AttachedFile, MessageContent, RemoteTarget } from './contracts/write-schemas.ts';
import type { Secret } from './secret.ts';

export interface MailProviderAdapter {
  readonly kind: string;
  connect(account: ImapAccountConfig, credential: Secret, signal: AbortSignal): Promise<MailSession>;
}

/** Read-only by construction: no mutating method exists here. See the session contract in plan section 4. */
export interface MailSession {
  openMailbox(path: string): Promise<MailboxSnapshot>;
  /** Resolves only on a complete answer. An empty array means the server says there are none. */
  searchUids(query: { fromUid: number; toUid?: number; since?: Date }): Promise<number[]>;
  /** May omit rows even on success. */
  fetchMetadata(uids: number[]): Promise<Map<number, MessageMeta>>;
  /** At most `maxBytes` from `offset` (0 if missing). Null when the server answers without the row. */
  fetchSource(uid: number, maxBytes: number, offset?: number): Promise<Uint8Array | null>;
  close(): Promise<void>;
  destroy(): void;
}

export interface FeedProviderAdapter {
  readonly kind: OAuthProviderKind;
  /** Sends nothing yet. `signal` ends every request of the session. */
  connect(account: OAuthAccountConfig, tokens: AccessTokens, signal: AbortSignal): FeedSession;
}
export interface AccessTokens {
  /** A token that is valid for at least the refresh margin. */
  get(signal: AbortSignal): Promise<Secret>;
  /** After a 401 for exactly this token. Refreshes once, however many callers report it. */
  replace(rejected: Secret, signal: AbortSignal): Promise<Secret>;
}
/** Read-only by construction: no mutating method exists here. See plan 2, sections 4 and 6.4. */
export interface FeedSession {
  /** Stable remote id of the label or folder. Throws `mailbox_missing`. */
  resolveMailbox(path: string): Promise<string>;
  /** Fixes the point from which changes count, before anything is listed. `serverTime` is the HTTP `Date` header, else the clock. */
  begin(mailboxId: string, since: Date): Promise<{ cursor: string; serverTime: Date }>;
  /**
   * One page of the listing, newest first if the provider orders it, or of the changes. Throws `cursor_expired`.
   * `done`: the listing is complete, or no newer change is known. The `next` of a listing's last page starts the changes.
   */
  page(mailboxId: string, cursor: string): Promise<{ items: FeedItem[]; next: string; done: boolean }>;
  /** The message as it is now. Null when it no longer exists. */
  state(id: string): Promise<FeedState | null>;
  /** Null when the message no longer exists. */
  source(id: string, sizeHint: number | null, maxBytes: number): Promise<{ bytes: Uint8Array; complete: boolean } | null>;
}

/**
 * Called directly before the first command that can change something, after all waiting, logging in and reading. Rejects
 * if the operation may no longer run. Then the method ends with this error and sends no further changing command.
 */
export type Dispatch = () => Promise<void>;
/** For a whole message, which some providers take in several requests (plan 4A, section 6.9). The call itself stays the last step before it can be sent or saved. */
export interface MessageDispatch {
  (): Promise<void>;
  /**
   * The same checks before a request that prepares the change and still sends nothing: a draft of the writer's own, its
   * attachments. Leaves the operation marked as not dispatched. Rejects like the call itself.
   */
  prepare(): Promise<void>;
  /** Before the writer deletes the draft that it made itself, also when the operation may no longer run (plan 4A, section 6.9). Rejects if the draft has to stay. */
  release(): Promise<void>;
}
export type ActionResult = 'done' | 'already_done' | 'gone';
/** The bytes, sender and recipients come from one request whose hash was checked. */
export interface OutgoingMessage {
  mime: Uint8Array;
  /**
   * The same message in parts, for a provider that takes a large one in several requests: the MIME without attachments,
   * the addresses by field, and each file with exactly the bytes whose digest was checked, in order.
   */
  parts: { mime: Uint8Array; to: readonly string[]; cc: readonly string[]; files: readonly { file: AttachedFile; bytes: Uint8Array }[] };
  subject: string;
  from: string;
  recipients: string[];
  /** Gmail only: the thread to join. */
  thread: string | null;
  /** IMAP only: the Drafts folder, or the Sent folder if Mailtrix stores the copy. */
  folder: string | null;
  /** Who stores the copy in Sent, as approved. The setting of the account may have changed since. */
  sentCopy: MessageContent['sent_copy'];
}
export interface SendResult {
  refusedRecipients: string[];
  /** The provider stores it itself; Mailtrix stored it; storing it failed. */
  sentCopy: 'provider' | 'stored' | 'failed';
}
/**
 * The write side of one account (plan 3, sections 4 and 6.6). Never given to a sync worker. Each method changes only the
 * named message. `outcome_unknown` means that the server may have acted; after every other error nothing has changed.
 */
export interface MailWriter {
  saveDraft(message: OutgoingMessage, dispatch: MessageDispatch): Promise<void>;
  applyLabel(target: RemoteTarget, label: string, dispatch: Dispatch): Promise<ActionResult>;
  archive(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  quarantine(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  /**
   * IMAP only, else `unsupported`. Asks the server for its folders before the first change: `mailbox_missing` if
   * `target.destination` is not one of them, `invalid_input` if it is one of `refusedFolders` or if the server marks it as
   * trash, junk, drafts or sent. Never makes a folder.
   */
  move(target: RemoteTarget, refusedFolders: readonly string[], dispatch: Dispatch): Promise<ActionResult>;
  trash(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  /** Fails with `unsupported` where the provider or its scope does not offer it. */
  erase(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  send(message: OutgoingMessage, dispatch: MessageDispatch): Promise<SendResult>;
  close(): Promise<void>;
}
export interface MailWriterFactory {
  /** Opens no connection yet. Methods above `write.policy` fail with `write_not_allowed` before one is made. */
  connect(account: AccountConfig, write: WriteSettings, signal: AbortSignal): MailWriter;
}

/**
 * True only when this keychain file is known to be unlocked. Rejects when the state cannot be read. Must never
 * open a dialog. Anything but true means that no item command may start.
 */
export type KeychainProbe = (keychainPath: string, signal: AbortSignal) => Promise<boolean>;

export interface CredentialStore {
  set(ref: CredentialRef, secret: Secret): Promise<void>;
  /** Writes the parts of one bundle, in order, as one operation. A failure may leave some of them behind. */
  setParts(parts: readonly { ref: string; secret: Secret }[]): Promise<void>;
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
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  headers: Record<string, string>;
  body?: string | Uint8Array;
  maxResponseBytes: number;
  /** Connect directly and ignore proxy settings. Set for every loopback destination. */
  direct: boolean;
  /** What a longer answer means. The default is `fail`, a `protocol_error`. */
  onLimit?: 'fail' | 'truncate';
  /** Refuse every address that is not public, with `channel_rejected`, before a connection is made. Implies `direct`. */
  guard?: 'public';
  /** Told while the request runs, for a caller that must know how far it came when no complete answer follows. */
  progress?: {
    /** The request was written completely. */
    written(): void;
    /** The answer began. Its body may still fail or never end. */
    answered(head: Pick<HttpResponse, 'status' | 'headers'>): void;
  };
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The exact bytes of `body`. The built-in transport always sets it. */
  bytes?: Uint8Array;
  /** Set when `onLimit: 'truncate'` cut the answer. */
  truncated?: boolean;
}
/** Never follows redirects: a 3xx is returned like any other status. */
/** Every failure is a `MailtrixError` with `requestSent`. */
export type HttpTransport = (request: HttpRequest, signal: AbortSignal) => Promise<HttpResponse>;

/** One WebSocket connection. Binary messages only. */
export interface SocketConnection {
  /**
   * The next message, in the order in which the server sent them. Null once the connection has ended, whoever ended it.
   * Rejects with `protocol_error`, and ends the connection, for text and for a message above `maxMessageBytes`.
   */
  receive(): Promise<Uint8Array | null>;
  /** Does nothing after the end. */
  send(message: Uint8Array): void;
  /** Idempotent. */
  close(): void;
}
/**
 * Resolves when the handshake is complete. Every failure is a `MailtrixError` that does not hold the address, which can be
 * a secret: `network_error` if there is no connection or the server refuses the handshake. The signal ends the handshake
 * and the connection.
 */
export type SocketConnector = (request: { url: string; maxMessageBytes: number }, signal: AbortSignal) => Promise<SocketConnection>;

export interface SecurityAnalyzer { analyze(message: ParsedMessage, context: SecurityContext): SecuritySignals }

export interface Clock {
  now(): Date;
  /** Resolves after `ms` of this clock's time. Rejects when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The IANA name of the zone that the computer is in now. It can change while the process runs. */
export type LocalZone = () => string;

/** Allowlisted fields only. Never subjects, addresses, bodies, server text or secrets. */
export interface LogFields {
  accountId?: string; mailboxId?: number; messageId?: number; profileId?: string; channelId?: string; botId?: string;
  code?: string; count?: number; durationMs?: number; state?: string;
}
export interface Logger { log(level: 'info' | 'warn' | 'error', event: string, fields?: LogFields): void }
