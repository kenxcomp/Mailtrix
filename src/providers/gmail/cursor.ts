import { z } from 'zod';
import { MailtrixError } from '../../domain/errors.ts';

/** `start` is the history id from which changes count. `after` (epoch seconds) is set while the label is listed. */
export interface GmailCursor { start: string; after?: number | undefined; page?: string | undefined }

const schema = z.strictObject({ start: z.string().regex(/^\d+$/), after: z.number().int().optional(), page: z.string().min(1).optional() });

export function encodeCursor({ start, after, page }: GmailCursor): string { return JSON.stringify({ start, after, page }); }

export function decodeCursor(text: string): GmailCursor {
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MailtrixError('cursor_expired', 'the stored position in the mailbox cannot be read');
  return parsed.data;
}
