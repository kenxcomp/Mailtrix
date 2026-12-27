import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MailWriter, MessageDispatch, OutgoingMessage, SendResult } from '../domain/ports.ts';
import type { AccountConfig } from '../domain/types.ts';
import { buildMime } from '../mime/build.ts';
import type { AuditDetail } from '../storage/audit.ts';
import { loadFiles } from './files.ts';
import type { MessageWork } from './work.ts';

/** Sends a message or saves it as a draft. Everything that can fail for certain is over before the writer starts. Null for a draft. */
export async function deliver(
  { db, home }: { db: DatabaseSync; home: string }, writer: MailWriter, kind: 'send' | 'forward' | 'save_draft', work: MessageWork, account: AccountConfig,
  dispatchWith: (detail: AuditDetail) => MessageDispatch,
): Promise<SendResult | null> {
  const message = await outgoing(db, home, work, account);
  const dispatch = dispatchWith({ mime_sha256: createHash('sha256').update(message.mime).digest('hex'), recipients: message.recipients.length });
  if (kind !== 'save_draft') return writer.send(message, dispatch);
  await writer.saveDraft(message, dispatch);
  return null;
}

async function outgoing(db: DatabaseSync, home: string, { content, recipients, subject, folder }: MessageWork, account: AccountConfig): Promise<OutgoingMessage> {
  const files = loadFiles(db, home, account.id, content.attachments ?? []);
  const mime = await buildMime(content, subject, recipients, files);
  const field = (name: 'to' | 'cc') => recipients.filter((one) => one.field === name).map(({ address }) => address);
  return {
    mime, parts: { mime: files.length === 0 ? mime : await buildMime(content, subject, recipients), to: field('to'), cc: field('cc'), files }, subject, from: content.from, recipients: recipients.map(({ address }) => address),
    thread: account.provider === 'gmail' ? content.thread : null, folder, sentCopy: content.sent_copy,
  };
}
