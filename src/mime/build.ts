import MailComposer from 'nodemailer/lib/mail-composer';
import type { MessageContent, Recipient } from '../domain/contracts/write-schemas.ts';

/** The message as bytes, a pure function of the request: every provider gets the same ones. The caller has checked all values. */
export async function buildMime(content: Pick<MessageContent, 'from' | 'text' | 'message_id' | 'date' | 'in_reply_to' | 'references'>, subject: string, recipients: readonly Recipient[]): Promise<Uint8Array> {
  const field = (name: Recipient['field']) => recipients.filter((r) => r.field === name).map(({ address }) => ({ name: '', address }));
  const composer = new MailComposer({
    from: { name: '', address: content.from }, to: field('to'), cc: field('cc'), subject, messageId: content.message_id, date: new Date(content.date),
    ...(content.in_reply_to === null ? {} : { inReplyTo: content.in_reply_to }), ...(content.references.length === 0 ? {} : { references: content.references }),
    // With one fixed encoding the library neither guesses from the text nor marks it as `format=flowed`.
    text: { content: content.text.replaceAll('\n', '\r\n'), contentTransferEncoding: 'base64' },
    disableFileAccess: true, disableUrlAccess: true,
  });
  return composer.compile().build();
}
