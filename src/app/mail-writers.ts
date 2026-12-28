import { NEEDED_POLICY, policyCovers, type OperationKind } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, MailWriter, MailWriterFactory } from '../domain/ports.ts';
import type { AccountConfig, EngineTimings, WriteSettings } from '../domain/types.ts';
import type { GmailPacers } from '../providers/gmail/pacing.ts';
import { createGmailWriter } from '../providers/gmail/writer.ts';
import { createGraphWriter } from '../providers/graph/writer.ts';
import { createImapMailWriter } from '../providers/imap/mail-writer.ts';
import { smtpOf } from '../storage/write-settings.ts';
import { REQUEST_TIMEOUT_MS } from './feed-sessions.ts';
import type { TokenSource } from './token-source.ts';

export interface WriterDeps {
  credentials: CredentialStore; tokens: TokenSource; http: HttpTransport; clock: Clock; timings: EngineTimings;
  /** Those of the process, so that sync and changes share one quota. */
  pacers: GmailPacers;
}

/** One writer for each provider. Only the executor gets this factory, never a sync worker. */
export function createMailWriters(deps: WriterDeps): MailWriterFactory {
  return { connect: (account, write, signal) => guarded(open(deps, account, write, signal), write) };
}

function open({ credentials, tokens, http, clock, timings, pacers }: WriterDeps, account: AccountConfig, write: WriteSettings, signal: AbortSignal): MailWriter {
  if (account.provider !== 'imap') {
    const api = { http, clock, tokens: tokens.forAccount(account), signal, timeoutMs: timings.socketIdleTimeoutMs ?? REQUEST_TIMEOUT_MS };
    return account.provider === 'gmail' ? createGmailWriter({ ...api, pace: pacers.forAccount(account.id, signal) }, write.policy) : createGraphWriter(api, write.policy);
  }
  return createImapMailWriter({ account, smtp: smtpOf(account, write), password: () => credentials.get(account.credentialRef), signal, timings });
}

/** The second barrier behind the executor: what is above the policy fails before a credential is read or a connection made. */
function guarded(writer: MailWriter, { policy }: WriteSettings): MailWriter {
  const allowed = <T>(kind: OperationKind, run: () => Promise<T>): Promise<T> => (policyCovers(policy, NEEDED_POLICY[kind]) ? run()
    : Promise.reject(new MailtrixError('write_not_allowed', 'the write policy of the account does not allow this')));
  return {
    saveDraft: (message, dispatch) => allowed('save_draft', () => writer.saveDraft(message, dispatch)),
    applyLabel: (target, label, dispatch) => allowed('label', () => writer.applyLabel(target, label, dispatch)),
    archive: (target, dispatch) => allowed('archive', () => writer.archive(target, dispatch)),
    quarantine: (target, dispatch) => allowed('quarantine', () => writer.quarantine(target, dispatch)),
    move: (target, refusedFolders, dispatch) => allowed('move', () => writer.move(target, refusedFolders, dispatch)),
    trash: (target, dispatch) => allowed('delete', () => writer.trash(target, dispatch)),
    erase: (target, dispatch) => allowed('delete', () => writer.erase(target, dispatch)),
    send: (message, dispatch) => allowed('send', () => writer.send(message, dispatch)),
    close: () => writer.close(),
  };
}
