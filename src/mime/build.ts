import { createHash } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { AttachedFile, MessageContent, Recipient } from '../domain/contracts/write-schemas.ts';

type Content = Pick<MessageContent, 'from' | 'text' | 'html' | 'message_id' | 'date' | 'in_reply_to' | 'references'>;

/**
 * The message as bytes, a pure function of the request and its files: every provider gets the same ones. The caller has
 * checked all values. Plain text comes before HTML, and attachments come last.
 */
export async function buildMime(content: Content, subject: string, recipients: readonly Recipient[], files: readonly { file: AttachedFile; bytes: Uint8Array }[] = []): Promise<Uint8Array> {
  const field = (name: Recipient['field']) => recipients.filter((r) => r.field === name).map(({ address }) => ({ name: '', address }));
  const composer = new MailComposer({
    from: { name: '', address: content.from }, to: field('to'), cc: field('cc'), subject, messageId: content.message_id, date: new Date(content.date),
    ...(content.in_reply_to === null ? {} : { inReplyTo: content.in_reply_to }), ...(content.references.length === 0 ? {} : { references: content.references }),
    text: textPart(content.text), ...(content.html == null ? {} : { html: textPart(content.html) }),
    attachments: files.map(({ file, bytes }) => ({ filename: file.filename, contentType: file.mime_type, contentDisposition: 'attachment' as const, contentTransferEncoding: 'base64' as const, content: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) })),
    // The library would take a random one.
    baseBoundary: createHash('sha256').update(content.message_id).digest('hex').slice(0, 32),
    disableFileAccess: true, disableUrlAccess: true,
  } as ConstructorParameters<typeof MailComposer>[0]);
  return composer.compile().build();
}

/** With one fixed encoding the library neither guesses from the text nor marks it as `format=flowed`. */
const textPart = (text: string) => ({ content: text.replaceAll('\n', '\r\n'), contentTransferEncoding: 'base64' as const });
