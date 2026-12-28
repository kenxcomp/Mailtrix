import type { AttachedFile, MessageContent, Recipient } from '../domain/contracts/write-schemas.ts';
import type { BodyFormat, DraftEngine, DraftOrigin } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig } from '../domain/types.ts';
import { hostOf, parseAddress } from './address.ts';
import { finishedBody, type BodyDraft } from './body.ts';
import { threadingFor } from './headers.ts';
import { checked, withOrigins } from './recipients.ts';
import type { SourceMessage } from './source.ts';

/** What a finished message takes from its draft. */
export interface DraftContent extends BodyDraft {
  id: string; revision: number; to: string[]; cc: string[]; subject: string; attachments: AttachedFile[];
  engine: DraftEngine | null; createdBy: DraftOrigin; /** See `StoredDraft`. */ typed: readonly string[];
}
export interface Outgoing { content: Omit<MessageContent, 'warnings'> & { body_format: BodyFormat; html: string | null; attachments: AttachedFile[] }; recipients: Recipient[]; subject: string }

/** The address that every message of the account comes from. */
export function senderOf(account: Pick<AccountConfig, 'address'>): string {
  const from = parseAddress(account.address);
  if (from === null) throw new MailtrixError('invalid_input', 'the address of this account cannot be written into a message');
  return from;
}

/** The complete message, with everything that a request or a save at the provider stores of it. */
export function outgoingMessage(draft: DraftContent, account: Pick<AccountConfig, 'address' | 'provider'>, source: SourceMessage | null, copy: Pick<MessageContent, 'sent_copy' | 'sent_folder'>, { id, now }: { id: string; now: number }): Outgoing {
  const from = senderOf(account);
  const { inReplyTo, references, thread } = threadingFor(draft.kind, draft.subject, source, account.provider);
  const { text, html } = finishedBody(draft, source);
  return {
    content: {
      from, text, body_format: draft.bodyFormat, html, attachments: draft.attachments, message_id: `<${id}@${hostOf(from)}>`, date: now,
      in_reply_to: inReplyTo, references, thread, draft_id: draft.id, draft_revision: draft.revision, draft_kind: draft.kind,
      engine: draft.engine ?? 'given', author: draft.createdBy, ...copy,
    },
    recipients: withOrigins(draft.kind, checked(draft), source, draft.createdBy, draft.typed), subject: draft.subject,
  };
}
