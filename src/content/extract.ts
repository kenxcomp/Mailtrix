import { MailtrixError } from '../domain/errors.ts';
import { MAX_ATTACHMENTS, readParts } from './parse-message.ts';

export interface ExtractJob { positions: readonly number[] | 'all'; limits: { files: number; bytes: number } }
/** `filename` and `mimeType` as they are stored for the message. */
export interface ExtractedFile { position: number; filename: string | null; mimeType: string | null; bytes: Uint8Array }

/** The content of attachments, found by the same reading of the source that made the stored list. */
export async function extractFiles(source: Buffer, { positions, limits }: ExtractJob): Promise<ExtractedFile[]> {
  const wanted = positions === 'all' ? null : new Set(positions);
  let bytes = 0;
  let refused: MailtrixError | null = null;
  const parts = await readParts(source, (position) => {
    if (wanted !== null && !wanted.has(position)) return null;
    if (position >= limits.files && wanted === null) refused ??= new MailtrixError('invalid_input', `the original has more than ${limits.files} attachments; name some of them`);
    return (chunk) => {
      bytes += chunk.length;
      if (bytes > limits.bytes) refused ??= new MailtrixError('message_too_large', `the attachments of the original have more than ${limits.bytes} bytes`);
      return refused === null;
    };
  });
  if (refused) throw refused;
  if (parts.failed) throw new MailtrixError('attachment_unavailable', 'the original cannot be read');
  const found = parts.attachments.slice(0, MAX_ATTACHMENTS);
  const chosen = wanted === null ? found.map((_, position) => position) : [...wanted].sort((a, b) => a - b);
  return chosen.map((position) => {
    const attachment = found[position];
    if (!attachment) throw new MailtrixError('attachment_unavailable', `the original has no attachment ${position + 1}`);
    return { position, filename: attachment.filename, mimeType: attachment.mimeType, bytes: Buffer.concat(parts.contents.get(position) ?? []) };
  });
}
