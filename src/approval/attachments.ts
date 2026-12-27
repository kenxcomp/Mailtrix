import { distinctNames } from '../compose/attachment-name.ts';
import { sentType } from '../compose/attachment-type.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';

export const bytesOf = (files: readonly { size: number }[]): number => files.reduce((sum, { size }) => sum + size, 0);

/** The limits of one message (plan 4A, section 6.7). */
export function assertWithinLimits(files: readonly { size: number }[]): void {
  if (files.length > LIMITS.attachmentsMax) throw new MailtrixError('invalid_input', `a message can have at most ${LIMITS.attachmentsMax} attachments`);
  if (bytesOf(files) > LIMITS.attachmentsMaxBytes) throw new MailtrixError('message_too_large', `the attachments of a message can have at most ${LIMITS.attachmentsMaxBytes} bytes together`);
}

/** Whether the files of a stored message are as Mailtrix writes them. */
export function areCleanAttachments(files: readonly AttachedFile[], isForward: boolean): boolean {
  const names = files.map(({ filename }) => filename);
  return files.length <= LIMITS.attachmentsMax && bytesOf(files) <= LIMITS.attachmentsMaxBytes
    && distinctNames(names).every((name, index) => name === names[index])
    && files.every(({ mime_type, origin, source_position }) => sentType(mime_type) === mime_type && (origin === 'file') === (source_position === null) && (origin === 'file' || isForward));
}
