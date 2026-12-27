import { MailtrixError } from '../../domain/errors.ts';

/** What the server says about sizes after `EHLO` (RFC 1870). `max` is null if it names no limit. */
export interface SizeOffer { offered: boolean; max: number | null }

export function readSizeOffer(extensions: ReadonlyMap<string, readonly string[]>): SizeOffer {
  const value = extensions.get('SIZE');
  const max = /^\d{1,15}$/.test(value?.[0] ?? '') ? Number(value![0]) : 0;
  // Zero means that there is no fixed limit.
  return { offered: value !== undefined, max: max === 0 ? null : max };
}

export function assertFits({ max }: SizeOffer, bytes: number): void {
  if (max !== null && bytes > max) throw tooLarge();
}
export const tooLarge = () => new MailtrixError('message_too_large', 'the message is larger than the mail server allows');
