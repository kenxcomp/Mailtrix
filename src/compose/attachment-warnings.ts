import type { AttachedFile, Warning } from '../domain/contracts/write-schemas.ts';
import { untrustedText } from '../domain/text.ts';
import { attachmentSignals } from '../security/attachments.ts';

const CODES = ['attachment_dangerous', 'attachment_disguised', 'attachment_macro'] as const;

/** Files that a receiver could be harmed by, or that a mail server may refuse. They are named, not forbidden. */
export function attachmentWarnings(files: readonly AttachedFile[]): Warning[] {
  const signals = files.map(({ filename, mime_type, size }) => ({ filename, codes: attachmentSignals({ filename: untrustedText(filename), rawFilename: filename, mimeType: untrustedText(mime_type), size }) }));
  return CODES.flatMap((code) => {
    const values = signals.filter(({ codes }) => codes.includes(code)).map(({ filename }) => filename);
    return values.length > 0 ? [{ code, values }] : [];
  });
}
