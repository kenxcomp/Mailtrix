import type { RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';
import type { ChannelContent, ChannelSeverity, EgressPolicy, LlmProviderKind, OAuthProviderKind, OutboundChannelKind, TlsMode } from '../domain/contracts/enums.ts';
import type { TelegramSecret, UrlSecret } from '../domain/contracts/oauth.ts';
import { createRedactor, type Redactor } from '../credentials/redactor.ts';
import type { Clock, CredentialStore, HttpTransport, LocalZone, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import type { SpecialFolder, WritePolicy } from '../domain/contracts/writes.ts';
import type { AccountConfig, ChannelConfig, DigestSection, EngineTimings, LlmProfile, WriteSettings } from '../domain/types.ts';
import { GmailPacers } from '../providers/gmail/pacing.ts';
import { openDatabase } from '../storage/database.ts';
import { accountService } from './account-service.ts';
import { approvalService } from './approval-service.ts';
import { auditService } from './audit-service.ts';
import { channelService } from './channel-service.ts';
import { chatService } from './chat-service.ts';
import type { ChatServices } from './chat-services.ts';
import { CredentialLifecycle } from './credential-lifecycle.ts';
import { draftService } from './draft-service.ts';
import { createHttpTransport } from './http.ts';
import type { HubServices } from './hub-services.ts';
import { instructionService } from './instruction-service.ts';
import { ensureInstructions } from './instruction-state.ts';
import { kenotexService } from './kenotex-service.ts';
import { llmService } from './llm-service.ts';
import type { OAuthLogin } from './login.ts';
import { silentLogger } from './logger.ts';
import { prepareHome } from './paths.ts';
import { rulebookService } from './rulebook-service.ts';
import { scheduleService } from './schedule-service.ts';
import { sectionService } from './section-service.ts';
import type { ServiceContext } from './service-context.ts';
import { systemZone } from '../schedule/zone.ts';
import { createTokenSource } from './token-source.ts';
import type { Confirm, SmtpSettings, WritePolicyChange, WritePolicyOptions, WriteServices } from './write-services.ts';

export interface NewAccount {
  id: string; address: string; host: string; port: number; tlsMode: TlsMode; username: string;
  label?: string; mailboxes?: string[]; trustedCertPem?: string; trustedAuthservIds?: string[];
  pollSeconds?: number; egressPolicy?: EgressPolicy; llmProfileId?: string;
}
export interface NewOAuthAccount {
  id: string; provider: OAuthProviderKind; address: string; clientId: string;
  /** Only for `outlook`. Defaults to `common`. */
  tenant?: string;
  label?: string; mailboxes?: string[]; trustedAuthservIds?: string[];
  pollSeconds?: number; egressPolicy?: EgressPolicy; llmProfileId?: string;
}
export interface NewChannel {
  id: string; kind: OutboundChannelKind;
  /** `important` if missing. */
  minSeverity?: ChannelSeverity;
  /** `minimal` if missing. More needs `accountIds`. */
  content?: ChannelContent;
  /** A list, or null for all accounts chosen explicitly. Missing: all accounts, and `content` must be `minimal`. */
  accountIds?: string[] | null;
  /** Telegram only, where `chatId` is required. */
  chatId?: string; topicId?: number;
  /** Webhook only. */
  allowLocalNetwork?: boolean;
}
export type ChannelSecret = UrlSecret | TelegramSecret;
/** The same rule: `content` above `minimal` needs `accountIds` in the same call. */
export type ChannelChange = Pick<NewChannel, 'minSeverity' | 'content' | 'accountIds'>;
export interface NewLlmProfile {
  id: string; provider: LlmProviderKind; baseUrl: string; model: string; runsLocally?: boolean; dailyLimit?: number;
}

/**
 * Points of an operation, in this order. `before_dispatch`: directly before the transaction that allows the first change.
 * `dispatched`: after it, before the first changing command. `answered`: the server has answered, nothing is stored yet.
 */
export type OperationCheckpoint = 'operation.before_dispatch' | 'operation.dispatched' | 'operation.answered';

/** Points where a test may simulate a crash or pause. Production never sets a hook. */
export type CredentialCheckpoint =
  | 'credential.ref_created' | 'credential.item_written' | 'credential.committed' | 'credential.before_cleanup'
  /** `account remove`, between the deletion of the upgrade backup and that of the account. */
  | 'account.backup_deleted';
export type ServiceCheckpoint =
  | CredentialCheckpoint
  /** `approvals.approve`: after the answer of the user and before the decision; after the transaction with the decision. */
  | 'approval.previewed' | 'approval.decided'
  /**
   * A change of the instructions: the new text has a temporary name; it has the final one, and the transaction is still
   * open. The callback runs synchronously there, and a promise that it returns is not waited for.
   */
  | 'instructions.written' | 'instructions.replaced'
  /** Storing files of a draft: the bytes have a temporary name; the rows are committed. */
  | 'attachments.fetched' | 'attachments.stored'
  | OperationCheckpoint;

export interface ServiceDeps {
  home: string;
  clock: Clock;
  credentials: CredentialStore;
  http?: HttpTransport;
  logger?: Logger;
  /** Learns every secret this instance creates, receives or reads. Share it with the logger. */
  redactor?: Redactor;
  /** For operations and requests to Kenotex. */
  timings?: EngineTimings;
  /** The zone of this computer. Defaults to what macOS says at that moment. */
  zone?: LocalZone;
  /** Folder with the files of Kenotex. Without it Kenotex is `kenotex_unavailable`: only the entry points know the real folder. */
  kenotexDir?: string;
  /** If it throws, the operation stops there and performs no further step, as if the process had died. */
  checkpoint?: (name: ServiceCheckpoint) => void | Promise<void>;
}

/** Everything the CLI can change. Every method validates input (`invalid_input`) and writes audit rows as `cli`. */
export interface Services extends WriteServices, HubServices, ChatServices {
  accounts: {
    add(input: NewAccount, password: Secret): Promise<void>;
    /** Logs in first. Nothing is stored unless every check of plan 2, section 6.3 passed. */
    addOAuth(input: NewOAuthAccount, login: OAuthLogin): Promise<void>;
    /** Repeats the login of an OAuth account and keeps its mail and cursors. `invalid_input` for an IMAP account. */
    reauth(id: string, login: OAuthLogin): Promise<void>;
    list(): AccountConfig[];
    /** `invalid_input` for an OAuth account. */
    setPassword(id: string, password: Secret): Promise<void>;
    setPolicy(id: string, policy: EgressPolicy): void;
    writeSettings(id: string): WriteSettings;
    /** Plan 3, sections 6.1 and 6.2. Every call gives the account a new generation. */
    setWritePolicy(id: string, policy: WritePolicy, options?: WritePolicyOptions): Promise<WritePolicyChange>;
    /** Logs in to the SMTP server first and sends no mail. `invalid_input` for an OAuth account. */
    setSmtp(id: string, settings: SmtpSettings): Promise<void>;
    /** Stores the path as given. Null asks the server for its own folder, `mailbox_missing` if it names none. */
    setFolder(id: string, folder: SpecialFolder, path: string | null): Promise<void>;
    resume(id: string): void;
    remove(id: string): Promise<void>;
    addMailbox(id: string, path: string): void;
    removeMailbox(id: string, path: string): void;
    /** Logs in and opens each mailbox read-only. Changes no stored state, except for a refreshed token bundle. */
    test(id: string): Promise<void>;
  };
  llm: {
    add(input: NewLlmProfile, apiKey: Secret | null): Promise<void>;
    list(): LlmProfile[];
    assign(accountId: string, profileId: string | null): void;
    remove(id: string): Promise<void>;
    /** Sends fixed synthetic text. */
    test(id: string): Promise<void>;
  };
  rules: {
    /**
     * Appends when `position` is missing; otherwise inserts there and shifts later rules. Returns the id.
     * `invalid_input` for an acting rule (plan 3, section 6.7), which needs the user's confirmation.
     */
    add(input: { name: string; match: RuleMatch; action: RuleAction; position?: number }): string;
    /** For every rule. Asks only for an acting one, and the answer is its name. */
    addConfirmed(input: { name: string; match: RuleMatch; action: RuleAction; position?: number }, confirm: Confirm): Promise<string>;
    /** Enabling an acting rule is `invalid_input` here. */
    setEnabled(id: string, enabled: boolean): void;
    enableConfirmed(id: string, confirm: Confirm): Promise<void>;
    remove(id: string): void;
  };
  preferences: { add(text: string): string; remove(id: string): void };
  channels: {
    add(input: NewChannel, secret: ChannelSecret): Promise<void>;
    /** By id, `native` included. */
    list(): ChannelConfig[];
    update(id: string, change: ChannelChange): void;
    setEnabled(id: string, enabled: boolean): void;
    /** `invalid_input` for `native`. */
    remove(id: string): Promise<void>;
    /** Sends one fixed text without mail content, also to a disabled channel. Rejects unless it was delivered. `invalid_input` for `native`. */
    test(id: string): Promise<void>;
  };
  sections: {
    /** Appends when `position` is missing. Positions may be equal; then the id decides. */
    add(input: { id: string; title: string; position?: number }): void;
    /** By position, then id. */
    list(): DigestSection[];
    rename(id: string, title: string): void;
    /** `conflict` while a rule uses it. */
    remove(id: string): void;
    /** Null removes the manual assignment. */
    assign(subscriptionId: string, sectionId: string | null): void;
  };
  close(): void;
}

/** Opens and migrates the database. One instance serves one CLI command. */
export function createServices(deps: ServiceDeps): Services {
  const home = prepareHome(deps.home);
  const db = openDatabase(home, 'readwrite');
  try {
    ensureInstructions(db, home, 'cli', () => deps.clock.now().getTime());
  } catch (error) {
    db.close();
    throw error;
  }
  const logger = deps.logger ?? silentLogger;
  const { clock, credentials, checkpoint } = deps;
  const http = deps.http ?? createHttpTransport();
  const redactor = deps.redactor ?? createRedactor();
  const lifecycle = new CredentialLifecycle({ home, db, clock, credentials, logger, actor: 'cli', ...(checkpoint ? { checkpoint } : {}) });
  const tokens = createTokenSource({
    home, db, clock, credentials, http, redactor, logger, actor: 'cli', checkpoint: (name) => (name === 'oauth.refresh_answered' ? undefined : checkpoint?.(name)),
  });
  const context: ServiceContext = {
    home, db, lifecycle, credentials, http, redactor, tokens, clock, now: () => clock.now().getTime(), pacers: new GmailPacers(clock),
    timings: deps.timings ?? {}, zone: deps.zone ?? systemZone, kenotexDir: deps.kenotexDir ?? null, checkpoint: async (name) => { await checkpoint?.(name); }, checkpointNow: (name) => { void checkpoint?.(name); },
  };
  let open = true;
  return {
    accounts: accountService(context),
    llm: llmService(context),
    ...rulebookService(context),
    channels: channelService(context),
    sections: sectionService(context),
    drafts: draftService(context),
    ...approvalService(context),
    audit: auditService(context),
    kenotex: kenotexService(context),
    instructions: instructionService(context),
    schedules: scheduleService(context),
    chats: chatService(context),
    close() {
      if (!open) return;
      open = false;
      db.close();
    },
  };
}
