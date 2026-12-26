import type { RemoteTarget } from './contracts/write-schemas.ts';

/**
 * Whether the user or another program has moved a message: `then` is where it was at a decision, `now` where it is at
 * present. For IMAP every copy counts. Outlook has one folder. With Gmail the inbox decides, because mail that is archived
 * keeps the labels of the user, and a label that was only added or taken away in the inbox is no move. Outside the inbox,
 * or if nobody knows about it, one of the labels of then is enough.
 */
export function isMoved(then: RemoteTarget, now: RemoteTarget): boolean {
  if (then.provider === 'imap' && now.provider === 'imap') return locationsOf(then) !== locationsOf(now);
  if (then.provider === 'imap' || now.provider === 'imap') return true;
  if (then.provider === 'gmail' && now.provider === 'gmail') {
    if (then.inbox !== null && now.inbox !== null && then.inbox !== now.inbox) return true;
    if (then.inbox && now.inbox) return false;
  }
  return !now.places.some((place) => then.places.includes(place));
}

const locationsOf = ({ locations }: Extract<RemoteTarget, { provider: 'imap' }>): string =>
  locations.map(({ mailbox, uidValidity, uid }) => JSON.stringify([mailbox, uidValidity, uid])).sort().join();
