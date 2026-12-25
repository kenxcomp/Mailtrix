import type { MailSession } from '../domain/ports.ts';
import type { Epoch, Owner, SyncDeps } from './ports.ts';

/**
 * Compares the tracked UID range with the server (plan section 6.1, "Reconcile"). Existence comes only from
 * a complete search and is stored before the flags are fetched. Any failure throws and changes nothing more.
 */
export async function reconcileMailbox(deps: SyncDeps, owner: Owner, session: MailSession, mailbox: { id: number; path: string }, epoch: Epoch): Promise<void> {
  const { uidValidity } = await session.openMailbox(mailbox.path);
  // The next cycle starts the new epoch.
  if (uidValidity !== epoch.uidValidity) return;
  const tracked = deps.store.trackedUids(epoch.id);
  if (tracked.length > 0) {
    const listed = new Set(await session.searchUids({ fromUid: tracked[0]!, toUid: tracked.at(-1)! }));
    await deps.store.applyExistence(owner, epoch.id, listed, deps.now().getTime());
    const present = tracked.filter((uid) => listed.has(uid));
    if (present.length > 0) await deps.store.applyFlags(owner, epoch.id, (await session.fetchMetadata(present)).values());
  }
  await deps.store.mailboxSucceeded(owner, mailbox.id, epoch.id, deps.now().getTime());
}
