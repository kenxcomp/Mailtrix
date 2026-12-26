import type { RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';
import type { ChannelContent, ChannelSeverity, EgressPolicy, LlmProviderKind, OAuthProviderKind, OutboundChannelKind, TlsMode } from '../domain/contracts/enums.ts';
import type { TelegramSecret, UrlSecret } from '../domain/contracts/oauth.ts';
import { createRedactor, type Redactor } from '../credentials/redactor.ts';
import type { Clock, CredentialStore, HttpTransport, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import type { AccountConfig, ChannelConfig, DigestSection, LlmProfile } from '../domain/types.ts';
import { openDatabase } from '../storage/database.ts';
import { accountService } from './account-service.ts';
import { channelService } from './channel-service.ts';
import { CredentialLifecycle } from './credential-lifecycle.ts';
import { createHttpTransport } from './http.ts';
import { llmService } from './llm-service.ts';
import type { OAuthLogin } from './login.ts';
import { silentLogger } from './logger.ts';
import { prepareHome } from './paths.ts';
import { rulebookService } from './rulebook-service.ts';
import { sectionService } from './section-service.ts';
import type { ServiceContext } from './service-context.ts';
import { createTokenSource } from './token-source.ts';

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

/** Points where a test may simulate a crash or pause. Production never sets a hook. */
export type ServiceCheckpoint =
  | 'credential.ref_created' | 'credential.item_written' | 'credential.committed' | 'credential.before_cleanup'
  /** `account remove`, between the deletion of the upgrade backup and that of the account. */
  | 'account.backup_deleted';

export interface ServiceDeps {
  home: string;
  clock: Clock;
  credentials: CredentialStore;
  http?: HttpTransport;
  logger?: Logger;
  /** Learns every secret this instance creates, receives or reads. Share it with the logger. */
  redactor?: Redactor;
  /** If it throws, the operation stops there and performs no further step, as if the process had died. */
  checkpoint?: (name: ServiceCheckpoint) => void | Promise<void>;
}

/** Everything the CLI can change. Every method validates input (`invalid_input`) and writes audit rows as `cli`. */
export interface Services {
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
    /** Appends when `position` is missing; otherwise inserts there and shifts later rules. Returns the id. */
    add(input: { name: string; match: RuleMatch; action: RuleAction; position?: number }): string;
    setEnabled(id: string, enabled: boolean): void;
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
  const logger = deps.logger ?? silentLogger;
  const { clock, credentials, checkpoint } = deps;
  const http = deps.http ?? createHttpTransport();
  const redactor = deps.redactor ?? createRedactor();
  const lifecycle = new CredentialLifecycle({ home, db, clock, credentials, logger, actor: 'cli', ...(checkpoint ? { checkpoint } : {}) });
  const tokens = createTokenSource({
    home, db, clock, credentials, http, redactor, logger, actor: 'cli', checkpoint: (name) => (name === 'oauth.refresh_answered' ? undefined : checkpoint?.(name)),
  });
  const context: ServiceContext = { home, db, lifecycle, credentials, http, redactor, tokens, clock, now: () => clock.now().getTime() };
  let open = true;
  return {
    accounts: accountService(context),
    llm: llmService(context),
    ...rulebookService(context),
    channels: channelService(context),
    sections: sectionService(context),
    close() {
      if (!open) return;
      open = false;
      db.close();
    },
  };
}
