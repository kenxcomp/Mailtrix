import type { DatabaseSync } from 'node:sqlite';
import type { OpenPorts } from '../chat/context.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { CredentialStore } from '../domain/ports.ts';
import type { EngineTimings } from '../domain/types.ts';
import { findFolder } from '../providers/imap/folder-move.ts';
import { getAccount } from '../storage/accounts.ts';
import { readWriteSettings, refusedFolders } from '../storage/write-settings.ts';
import type { LlmRunner } from '../triage/runner.ts';
import { required } from './service-context.ts';

export interface ChatPortDeps { db: DatabaseSync; credentials: CredentialStore; timings: EngineTimings; runnerFor: (accountId: string) => LlmRunner; onWork: () => void }

/** All that a chat can ask for beside the database: a model under the rules of the account, and the name of a folder. */
export function createChatPorts({ db, credentials, timings, runnerFor, onWork }: ChatPortDeps): OpenPorts {
  // Kept, because a runner remembers that a model does not answer.
  const runners = new Map<string, LlmRunner>();
  return {
    runnerFor(accountId) {
      let runner = runners.get(accountId);
      if (!runner) runners.set(accountId, runner = runnerFor(accountId));
      return runner;
    },
    async findFolder(accountId, folder, signal, assertWanted) {
      const account = required(getAccount(db, accountId), 'account');
      if (account.provider !== 'imap') throw new MailtrixError('unsupported', 'only IMAP accounts have folders to move mail to');
      return findFolder(account, await credentials.get(account.credentialRef), folder, refusedFolders(readWriteSettings(db, accountId)), signal, assertWanted, timings);
    },
    onWork,
  };
}
