import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { deleteBackupOf } from '../storage/backup.ts';
import { dropAccountFromChannels } from '../storage/channel-store.ts';
import { setRefState } from '../storage/credential-refs.ts';
import { endExpiredClaims } from '../storage/operations.ts';
import { dropAccountFromSchedules } from '../storage/schedules.ts';
import { cleanAttachments } from './attachment-cleanup.ts';
import { required, type ServiceContext } from './service-context.ts';

/**
 * The backup goes first. A crash in between costs the way back to the earlier version, but the mail of a removed account never
 * stays behind in a copy. Its attachments go last, because their rows have to be gone before.
 */
export async function removeAccount({ db, home, lifecycle, now }: ServiceContext, id: string): Promise<void> {
  const seen = required(getAccount(db, id), 'account');
  const unchanged = () => {
    const current = required(getAccount(db, id), 'account');
    if (current.generation !== seen.generation) throw new MailtrixError('conflict', 'the account changed while it was being removed');
    return current;
  };
  await lifecycle.exclusive(async (steps) => {
    unchanged();
    if (deleteBackupOf(home, id)) await steps.reach('account.backup_deleted');
    await steps.release(() => {
      const { credentialRef } = unchanged();
      dropAccountFromChannels(db, id);
      dropAccountFromSchedules(db, id, now());
      // Their process is gone, and with the rows nobody could write the end any more. An executor within its claim writes its own.
      endExpiredClaims(db, 'cli', id, now(), () => null);
      db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      setRefState(db, credentialRef, 'deleting', now());
      writeAudit(db, { at: now(), actor: 'cli', event: 'account.removed', accountId: id, detail: {} });
    });
  });
  await cleanAttachments(db, home, now);
}
