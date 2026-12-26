import { randomUUID } from 'node:crypto';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import { assertStorable } from '../credentials/keychain.ts';
import type { AccountConfig } from '../domain/types.ts';
import { createImapProvider } from '../providers/imap/provider.ts';
import {
  clearFailure, getAccount, getProfile, insertAccount, listAccounts, listMailboxPaths,
} from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';
import { validAccount, validMailbox, validPolicy } from './validation.ts';

const TEST_TIMEOUT_MS = 90_000;

export function accountService({ db, lifecycle, credentials, now }: ServiceContext): Services['accounts'] {
  const account = (id: string): AccountConfig => required(getAccount(db, id), 'account');
  const audit = (event: Parameters<typeof writeAudit>[1]['event'], accountId: string, detail = {}) => writeAudit(db, { at: now(), actor: 'cli', event, accountId, detail });

  return {
    async add(input, password) {
      const valid = validAccount(input);
      assertStorable(password);
      const refuseTaken = () => { if (getAccount(db, valid.id)) throw new MailtrixError('conflict', 'an account with this id already exists'); };
      refuseTaken();
      const { mailboxes, ...config } = valid;
      await lifecycle.exclusive((steps) => steps.store('imap', password, (ref) => {
        refuseTaken();
        if (config.llmProfileId !== null) required(getProfile(db, config.llmProfileId), 'model profile');
        insertAccount(db, { ...config, generation: randomUUID(), credentialRef: ref, provider: 'imap', enabled: true }, mailboxes, now());
        audit('account.added', config.id, { egress_policy: config.egressPolicy, mailboxes: mailboxes.length });
        audit('credential.stored', config.id, { ref, kind: 'imap' });
        if (config.llmProfileId !== null) audit('llm_profile.assigned', config.id, { profile: config.llmProfileId });
      }));
    },
    async addOAuth() { notImplemented('OAuth login'); },
    async reauth() { notImplemented('OAuth login'); },
    list: () => listAccounts(db),
    async setPassword(id, password) {
      // Read before waiting for the lock: an account that is replaced meanwhile must not get this password.
      const seen = account(id);
      assertStorable(password);
      await lifecycle.exclusive((steps) => steps.store('imap', password, (ref) => {
        const current = getAccount(db, id);
        if (current?.generation !== seen.generation || current.credentialRef !== seen.credentialRef) {
          throw new MailtrixError('conflict', 'the account changed while the password was being stored');
        }
        db.prepare('UPDATE accounts SET credential_ref = ?, generation = ? WHERE id = ?').run(ref, randomUUID(), id);
        setRefState(db, seen.credentialRef, 'deleting', now());
        clearFailure(db, id);
        audit('credential.stored', id, { ref, kind: 'imap' });
      }));
    },
    setPolicy(id, policy) {
      const valid = validPolicy(policy);
      immediateBlocking(db, () => {
        const previous = account(id).egressPolicy;
        db.prepare('UPDATE accounts SET egress_policy = ? WHERE id = ?').run(valid, id);
        audit('account.egress_changed', id, { from: previous, to: valid });
      });
    },
    resume(id) {
      immediateBlocking(db, () => {
        account(id);
        db.prepare('UPDATE accounts SET generation = ? WHERE id = ?').run(randomUUID(), id);
        clearFailure(db, id);
        audit('account.resumed', id);
      });
    },
    async remove(id) {
      const seen = account(id);
      await lifecycle.exclusive((steps) => steps.release(() => {
        const current = account(id);
        if (current.generation !== seen.generation) throw new MailtrixError('conflict', 'the account changed while it was being removed');
        db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
        setRefState(db, current.credentialRef, 'deleting', now());
        audit('account.removed', id);
      }));
    },
    addMailbox(id, path) {
      const valid = validMailbox(path);
      immediateBlocking(db, () => {
        account(id);
        if (listMailboxPaths(db, id).includes(valid)) throw new MailtrixError('conflict', 'the mailbox is already part of the account');
        db.prepare('INSERT INTO mailboxes (account_id, path) VALUES (?, ?)').run(id, valid);
      });
    },
    removeMailbox(id, path) {
      const valid = validMailbox(path);
      immediateBlocking(db, () => {
        account(id);
        if (db.prepare('DELETE FROM mailboxes WHERE account_id = ? AND path = ?').run(id, valid).changes === 0) {
          throw new MailtrixError('not_found', 'the mailbox is not part of the account');
        }
      });
    },
    async test(id) {
      const config = account(id);
      if (config.provider !== 'imap') notImplemented('OAuth account test');
      const paths = listMailboxPaths(db, id);
      const password = await credentials.get(config.credentialRef);
      const session = await createImapProvider().connect(config, password, AbortSignal.timeout(TEST_TIMEOUT_MS));
      try {
        for (const path of paths) await session.openMailbox(path);
      } finally {
        await session.close();
      }
    },
  };
}
