import type { RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';
import type { EgressPolicy, LlmProviderKind, TlsMode } from '../domain/contracts/enums.ts';
import { notImplemented } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';
import type { AccountConfig, LlmProfile } from '../domain/types.ts';

export interface NewAccount {
  id: string; address: string; host: string; port: number; tlsMode: TlsMode; username: string;
  label?: string; mailboxes?: string[]; trustedCertPem?: string; trustedAuthservIds?: string[];
  pollSeconds?: number; egressPolicy?: EgressPolicy; llmProfileId?: string;
}
export interface NewLlmProfile {
  id: string; provider: LlmProviderKind; baseUrl: string; model: string; runsLocally?: boolean; dailyLimit?: number;
}

/** Points where a test may simulate a crash or pause. Production never sets a hook. */
export type ServiceCheckpoint =
  | 'credential.ref_created' | 'credential.item_written' | 'credential.committed' | 'credential.before_cleanup';

export interface ServiceDeps {
  home: string;
  clock: Clock;
  credentials: CredentialStore;
  http?: HttpTransport;
  logger?: Logger;
  /** If it throws, the operation stops there and performs no further step, as if the process had died. */
  checkpoint?: (name: ServiceCheckpoint) => void | Promise<void>;
}

/** Everything the CLI can change. Every method validates input (`invalid_input`) and writes audit rows as `cli`. */
export interface Services {
  accounts: {
    add(input: NewAccount, password: Secret): Promise<void>;
    list(): AccountConfig[];
    setPassword(id: string, password: Secret): Promise<void>;
    setPolicy(id: string, policy: EgressPolicy): void;
    resume(id: string): void;
    remove(id: string): Promise<void>;
    addMailbox(id: string, path: string): void;
    removeMailbox(id: string, path: string): void;
    /** Logs in and opens each mailbox read-only. Changes no stored state. */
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
  close(): void;
}
export function createServices(_deps: ServiceDeps): Services { return notImplemented('createServices'); }
