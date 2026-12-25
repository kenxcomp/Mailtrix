import { createHash } from 'node:crypto';
import type { MessageMeta } from '../domain/types.ts';

/**
 * Plan section 5, "Message identity". Never the Message-ID: its value is up to the sender, who could
 * hide a mail behind a known one.
 */
export function contentKey(source: Uint8Array, complete: boolean, meta: Pick<MessageMeta, 'size' | 'receivedAt'>): string {
  const hash = createHash('sha256').update(source).digest('hex');
  // Size and receive time survive a move and tell apart mails that share a long beginning.
  return complete ? `full:${hash}` : `cut:${hash}:${meta.size}:${meta.receivedAt.getTime()}`;
}

export function placeholderKey(mailboxId: number, uidValidity: string, uid: number): string {
  return `placeholder:${mailboxId}:${uidValidity}:${uid}`;
}
