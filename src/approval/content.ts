import { z } from 'zod';
import { parseAddress } from '../compose/address.ts';
import { isCleanDocument, plainOf } from '../compose/html.ts';
import { cleanLine, cleanText } from '../compose/text.ts';
import type { ApprovalColumns } from '../domain/contracts/canonical.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { APPROVAL_CONTENT_SCHEMAS, recipientSchema, type MessageContent, type Recipient } from '../domain/contracts/write-schemas.ts';
import type { ApprovalAction } from '../domain/contracts/writes.ts';
import { areCleanAttachments } from './attachments.ts';
import { payloadHash } from './hash.ts';

export type ContentOf<A extends ApprovalAction> = z.output<(typeof APPROVAL_CONTENT_SCHEMAS)[A]>;
/** What a request will do, read from its row. */
export type RequestContent = { [A in ApprovalAction]: { action: A; content: ContentOf<A>; recipients: Recipient[]; subject: string | null } }[ApprovalAction];

const recipientsSchema = z.array(recipientSchema);

/** The content of a row that is what its hash says, or null. Everything that is sent or changed comes from this result. */
export function intactContent(row: ApprovalColumns & { action: ApprovalAction; payload_sha256: string }): RequestContent | null {
  if (payloadHash(row) !== row.payload_sha256) return null;
  const request = parseContent(row);
  return request && isClean(request) ? request : null;
}

/** For lists, which show an altered request too. */
export function parseContent(row: Pick<ApprovalColumns, 'recipients_json' | 'content_json' | 'subject'> & { action: ApprovalAction }): RequestContent | null {
  const content = APPROVAL_CONTENT_SCHEMAS[row.action].safeParse(JSON.parse(row.content_json));
  const recipients = recipientsSchema.safeParse(JSON.parse(row.recipients_json));
  if (!content.success || !recipients.success) return null;
  return { action: row.action, content: content.data, recipients: recipients.data, subject: row.subject } as RequestContent;
}

/** A request is made clean. One that is not was written by something else, whatever its hash says. */
function isClean(request: RequestContent): boolean {
  switch (request.action) {
    case 'send': case 'forward':
      return (request.action === 'forward') === (request.content.draft_kind === 'forward') && isCleanMessage(request.content, request.subject, request.recipients);
    case 'label': return isLine(request.content.label) && request.recipients.length === 0;
    case 'kenotex_todo': return isLine(request.content.title) && cleanText(request.content.description) === request.content.description && request.content.category !== null;
    case 'kenotex_event': return isLine(request.content.title) && cleanText(request.content.description) === request.content.description && request.content.start !== null && request.content.end !== null;
    default: return request.recipients.length === 0;
  }
}

const isLine = (text: string): boolean => text !== '' && cleanLine(text) === text;
const MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]+>$/;

export function isCleanMessage(content: MessageContent, subject: string | null, recipients: readonly Recipient[]): boolean {
  const addresses = [content.from, ...recipients.map(({ address }) => address)];
  return subject !== null && cleanLine(subject) === subject && cleanText(content.text) === content.text && Buffer.byteLength(content.text) <= LIMITS.draftBodyMaxBytes
    && hasCleanBody(content) && areCleanAttachments(content.attachments ?? [], content.draft_kind === 'forward')
    && recipients.length >= 1 && recipients.length <= LIMITS.recipientsMax && recipients.some(({ field }) => field === 'to')
    && addresses.every((address) => parseAddress(address) === address)
    && [content.message_id, ...content.references, ...(content.in_reply_to === null ? [] : [content.in_reply_to])].every((id) => MESSAGE_ID.test(id));
}

/** What was shown as text is what a reader of the HTML part sees too. */
function hasCleanBody({ body_format = 'plain', html = null, text }: MessageContent): boolean {
  return body_format === 'plain' ? html === null : html !== null && isCleanDocument(html) && plainOf(html) === text;
}
