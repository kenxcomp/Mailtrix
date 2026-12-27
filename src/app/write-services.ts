import type { CliResultOf, Recipient, Warning } from '../domain/contracts/write-schemas.ts';
import type { Category, ErrorCode, TlsMode } from '../domain/contracts/enums.ts';
import type {
  ApprovalAction, ApprovalState, AttachmentOrigin, AttachmentState, BodyFormat, DraftEngine, DraftFallbackReason, DraftKind, DraftOrigin, DraftState, DraftTarget, OperationOutcome, OperationState,
  RequestActor, SentCopyMode, SpecialFolder, WritePolicy,
} from '../domain/contracts/writes.ts';
import type { SendResult } from '../domain/ports.ts';
import type { SpecialFolders } from '../domain/types.ts';
import type { OAuthLogin } from './login.ts';

/**
 * Asks the person at the terminal: shows `text` and resolves to what was typed, without its line end. The service
 * compares the answer. The CLI passes a function that fails with `invalid_input` unless standard input and standard error
 * are a terminal. There is no default: without it, an action that needs a confirmation is `invalid_input`.
 */
export type Confirm = (question: { text: string }) => Promise<string>;

export interface WritePolicyOptions {
  /** For raising. The answer is the account id. */
  confirm?: Confirm;
  /** For an OAuth account whose stored login does not hold the scopes. Not used otherwise. */
  login?: OAuthLogin;
}
export interface WritePolicyChange {
  from: WritePolicy; to: WritePolicy;
  /** For IMAP after raising, else empty. */
  folders: SpecialFolders; missingFolders: SpecialFolder[];
  /** The stored token can still do more than the new policy allows, until `account reauth`. */
  tokenIsWider: boolean;
}
export interface SmtpSettings {
  preset?: 'icloud'; host?: string;
  /** `tls` if missing. */
  tlsMode?: TlsMode;
  /** The default port of the TLS mode if missing. */
  port?: number;
  /** The user name of the account if missing. */
  username?: string;
  trustedCertPem?: string;
  /** `append` if missing. */
  sentCopy?: SentCopyMode;
}

export interface NewDraft {
  accountId: string; kind: DraftKind;
  /** Required, except for `new`. */
  messageId?: string;
  to?: string[]; cc?: string[]; subject?: string;
  /** Exactly one of both; a forward may have neither. */
  body?: string; intent?: string;
  /** True if missing. */
  includeQuote?: boolean;
  /** `local` if missing. */
  saveTo?: DraftTarget;
  /** `plain` if missing. */
  bodyFormat?: BodyFormat;
  /** Only for a forward. */
  attachOriginal?: OriginalSelection;
}
/** Attachments of the original: all, or by their place in it, counted from 1. */
export type OriginalSelection = 'all' | number[];
export interface DraftAttachment { filename: string; mimeType: string; size: number; sha256: string; origin: AttachmentOrigin }
export interface Draft {
  id: string; accountId: string; kind: DraftKind; messageId: string | null; state: DraftState; revision: number;
  to: string[]; cc: string[]; subject: string;
  /** Complete, as it would be sent. Null while `generating`. */
  body: string | null;
  engine: DraftEngine | null; fallbackReason: DraftFallbackReason | null; createdBy: DraftOrigin;
  saveTo: DraftTarget; saveState: OperationState | null; warnings: Warning[]; createdAt: Date; updatedAt: Date;
  bodyFormat: BodyFormat; attachmentsState: AttachmentState; attachmentsError: ErrorCode | null;
  /** In the order in which they are sent. */
  attachments: DraftAttachment[];
}

/** What `list_approvals` shows, without its wrapping. */
export interface Approval {
  id: string; accountId: string; action: ApprovalAction; actor: RequestActor; state: ApprovalState; outcome: OperationOutcome | null;
  messageId: string | null; draftId: string | null; subject: string | null; recipients: Recipient[]; warnings: Warning[];
  createdAt: Date; expiresAt: Date; decidedAt: Date | null;
}
/** An existing open request for the same thing is returned instead of a second one. */
export interface RequestReceipt { approvalId: string; expiresAt: Date; warnings: Warning[] }
export interface ApprovalPreview extends Approval {
  /** Everything that `approval show` prints. */
  text: string;
  /** Its first `LIMITS.approvalCodeChars` characters are the code. */
  payloadSha256: string;
  /** The HTML part of a message, as it would be sent. Null if there is none. */
  html: string | null;
}
export interface OperationResult {
  state: 'done' | 'failed' | 'unknown'; outcome: OperationOutcome;
  /** Addresses that the SMTP server did not accept. */
  refusedRecipients: string[];
  /** Only for a message that was sent. */
  sentCopy: SendResult['sentCopy'] | null;
}

export interface KenotexItemInput {
  /** `todo` if missing and no model says otherwise. */
  kind?: 'todo' | 'event';
  /** If given, no model is asked. */
  title?: string; deadline?: string; start?: string; end?: string;
}

/** The write side of `Services`. Every method acts as `cli`. */
export interface WriteServices {
  drafts: {
    /** Writes the notes out, and stores the local `files` and the attachments of the original, before it resolves. */
    create(input: NewDraft, files?: readonly string[]): Promise<Draft>;
    /** Newest first, without discarded ones. */
    list(accountId?: string): Draft[];
    get(id: string): Draft;
    /** Replaces the user's text. A quote or forwarded original stays below it. */
    update(id: string, body: string): Draft;
    /** Queues the current revision for the daemon or the next `sync --once`. */
    save(id: string): void;
    /** Copies local files into the store. Each of these three raises the revision; requests that exist keep what they hold. */
    attach(id: string, files: readonly string[]): Promise<Draft>;
    /** `place` counts from 1. `not_found` if there is none. */
    detach(id: string, place: number): Draft;
    /** Fetches attachments of the original now, in place of those of the original that the draft has. Without a selection the one that the draft was made with. */
    attachOriginal(id: string, selection?: OriginalSelection): Promise<Draft>;
    /**
     * Has a model write the user's own text anew after this wish. A quote or the original stays below it. `llm_unavailable`,
     * `egress_denied` and the other codes of a question without an answer; the draft is then as it was.
     */
    revise(id: string, wish: string): Promise<Draft>;
    discard(id: string): void;
    /** A request to send, or to forward for a forward draft. */
    send(id: string): RequestReceipt;
  };
  /** Each makes a request and changes nothing at the provider, except `setCategory`, which makes none. */
  mail: {
    label(messageId: string, label: string): RequestReceipt;
    archive(messageId: string): RequestReceipt;
    quarantine(messageId: string): RequestReceipt;
    /** `unsupported` unless it is an IMAP account. Whether the folder exists is looked up when the request is carried out. */
    move(messageId: string, folder: string): RequestReceipt;
    delete(messageId: string, options?: { permanent?: boolean }): RequestReceipt;
    /** The user's own category, for Mailtrix only and at once. Null takes it back. `conflict` for a message that is not triaged yet. */
    setCategory(messageId: string, category: Category | null): void;
  };
  approvals: {
    /** Newest first. Only `pending` and `running` ones unless `all` is set. */
    list(options?: { all?: boolean }): Approval[];
    show(id: string): ApprovalPreview;
    /**
     * Shows the preview, asks for the code, stores the decision and runs the operation in this process. Fails with
     * `approval_invalid` and its `refusal` if a check fails before the operation exists. Otherwise it resolves,
     * whatever the operation's end is.
     */
    approve(id: string, confirm: (preview: ApprovalPreview) => Promise<string>): Promise<OperationResult>;
    /** `approval_invalid` with `not_pending` or `expired` if there is nothing to reject. */
    reject(id: string): void;
  };
  audit: {
    list(options?: { accountId?: string; limit?: number; cursor?: string }): CliResultOf<'audit list'>;
    verify(): CliResultOf<'audit verify'>;
  };
  kenotex: {
    /** Checks the running Kenotex and stores its identity. `invalid_input` for an unknown category or no account. */
    enable(input: { categoryId: string; accountIds: string[] }): Promise<{ identity: string; category: { id: string; name: string } }>;
    disable(): void;
    /** Reads the database only. */
    status(): CliResultOf<'kenotex status'>;
    /** Works before `enable` too, and then checks against the instance file alone. */
    categories(): Promise<{ id: string; name: string }[]>;
    propose(messageId: string, input?: KenotexItemInput): Promise<RequestReceipt>;
  };
}
