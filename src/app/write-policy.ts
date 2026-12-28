import { randomUUID } from 'node:crypto';
import { POLICY_SCOPES } from '../domain/contracts/oauth.ts';
import { policyCovers, SPECIAL_FOLDERS, type WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig, OAuthAccountConfig, SpecialFolders, WriteSettings } from '../domain/types.ts';
import { beyondPolicy, coversPolicy, higherPolicy } from '../oauth/scopes.ts';
import { getAccount } from '../storage/accounts.ts';
import { rejectRequestsAbove } from '../storage/approvals.ts';
import { writeAudit } from '../storage/audit.ts';
import { endOperationsAbove } from '../storage/operations.ts';
import { immediateWithRetry } from '../storage/transaction.ts';
import { readWriteSettings, smtpOf, storeFolders, storeWritePolicy } from '../storage/write-settings.ts';
import { confirmed } from './confirmation.ts';
import { renewLogin } from './oauth-account.ts';
import { required, type ServiceContext } from './service-context.ts';
import { askSpecialFolders, mergeFolders } from './special-folders.ts';
import { loadBundle } from './token-bundle.ts';
import { validWritePolicy } from './validation.ts';
import type { WritePolicyChange, WritePolicyOptions } from './write-services.ts';

const ALLOWS: Record<WritePolicy, string> = {
  read_only: 'read mail only',
  drafts_only: 'save drafts in its Drafts folder',
  triage_actions: 'save drafts, and label, archive and move mail to Junk or another folder, by rules that you confirm or with your approval',
  gated_send: 'save drafts, label, archive and move mail to Junk or another folder, and, with your approval for each one, send, forward and delete mail',
};

/**
 * Plan 3, section 6.1. Every call gives the account a new generation, also one that changes nothing: it cancels a raise
 * that is still waiting for its login. A raise stores everything in one transaction or nothing.
 */
export async function setWritePolicy(context: ServiceContext, id: string, value: WritePolicy, { confirm, login }: WritePolicyOptions = {}): Promise<WritePolicyChange> {
  const { db } = context;
  const policy = validWritePolicy(value);
  const account = required(getAccount(db, id), 'account');
  const before = readWriteSettings(db, id);
  const raises = !policyCovers(before.policy, policy);
  if (raises) {
    if (account.provider === 'imap' && policy === 'gated_send' && !smtpOf(account, before)) throw new MailtrixError('invalid_input', 'sending needs a mail server first; run "mailtrix account set-smtp"');
    await confirmed(confirm, id, `The account ${id} (${account.address}) will be allowed to ${ALLOWS[policy]}.\nType the account id to confirm: `);
    if (account.provider === 'imap') {
      const found = await askSpecialFolders(context, account);
      await immediateWithRetry(db, () => {
        unchanged(context, account);
        storeFolders(db, id, mergeFolders(readWriteSettings(db, id).folders, found));
        store(context, account, before.policy, policy, 'read_only');
      });
    } else await raiseOAuth(context, account, before, policy, login);
  } else {
    await immediateWithRetry(db, () => {
      // A lower policy wins over whatever else happens to the account, so its generation is not compared.
      const { policy: current, grantedPolicy } = readWriteSettings(db, id);
      if (!policyCovers(current, policy)) throw changed();
      store(context, account, current, policy, grantedPolicy);
    });
  }
  return describe(account, before.policy, policy, raises, readWriteSettings(db, id));
}

/** Without a new login if the stored one already holds the scopes. Its own list decides, not what was agreed to once. */
async function raiseOAuth(context: ServiceContext, account: OAuthAccountConfig, { policy: from, grantedPolicy }: WriteSettings, policy: WritePolicy, login: WritePolicyOptions['login']): Promise<void> {
  const granted = higherPolicy(policy, grantedPolicy);
  const scopes = await loadBundle(context, account).then(({ bundle }) => bundle.scopes, (error: unknown) => {
    if (error instanceof MailtrixError && error.code === 'credential_missing') return [];
    throw error;
  });
  if (coversPolicy(account.provider, scopes, policy)) {
    await immediateWithRetry(context.db, () => { unchanged(context, account); store(context, account, from, policy, granted); });
    return;
  }
  if (!login) throw new MailtrixError('invalid_input', 'this write policy needs a new login');
  await renewLogin(context, account, { needed: policy, agreed: granted }, login, () => store(context, account, from, policy, granted));
}

const changed = () => new MailtrixError('conflict', 'the account changed while its write policy was being set');

function unchanged({ db }: ServiceContext, seen: AccountConfig): void {
  if (getAccount(db, seen.id)?.generation !== seen.generation) throw changed();
}

function store({ db, now }: ServiceContext, { id }: AccountConfig, from: WritePolicy, to: WritePolicy, granted: WritePolicy): void {
  storeWritePolicy(db, id, to, granted, randomUUID());
  endOperationsAbove(db, id, to, now());
  rejectRequestsAbove(db, id, to, now());
  writeAudit(db, { at: now(), actor: 'cli', event: 'account.write_policy_changed', accountId: id, detail: { from, to } });
}

function describe({ provider }: AccountConfig, from: WritePolicy, to: WritePolicy, raised: boolean, { grantedPolicy, folders }: WriteSettings): WritePolicyChange {
  const shown: SpecialFolders = raised && provider === 'imap' ? folders : {};
  return {
    from, to, folders: shown, missingFolders: raised && provider === 'imap' ? SPECIAL_FOLDERS.filter((folder) => !shown[folder]) : [],
    tokenIsWider: provider !== 'imap' && beyondPolicy(provider, POLICY_SCOPES[provider][grantedPolicy], to).length > 0,
  };
}
