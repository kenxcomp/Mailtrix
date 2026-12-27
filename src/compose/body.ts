import { LIMITS } from '../domain/contracts/limits.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import type { BodyFormat, DraftKind } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { htmlDocument, isCleanDocument, plainOf, textAsHtml } from './html.ts';
import { renderMarkdown } from './markdown.ts';
import type { SourceMessage } from './source.ts';
import { cleanLine, cleanText, cutBytes } from './text.ts';

/** For the names and addresses of the original, which have no limit of their own. */
const LISTED = 50;
const NAME_CHARS = 200;

export interface BodyDraft {
  kind: DraftKind;
  /** The own text, Markdown for that format. */
  text: string;
  includeQuote: boolean; bodyFormat: BodyFormat; attachments: readonly Pick<AttachedFile, 'origin' | 'source_position'>[];
}
/** `text` is what a reader without HTML sees. For Markdown it is made from `html` and from nothing else. */
export interface FinishedBody { text: string; html: string | null }

/** The finished message: the own text, then the quote of an answer or the original of a forward, which are never read as Markdown. */
export function finishedBody(draft: BodyDraft, source: SourceMessage | null): FinishedBody {
  const { kind, text, bodyFormat, includeQuote } = draft;
  const original = source !== null && kind !== 'new' && (kind === 'forward' || includeQuote) ? source : null;
  if (bodyFormat === 'markdown') return richBody(draft, original);
  if (!original) return { text, html: null };
  if (kind !== 'forward') return { text: joined(text, `${introOf(original)}\n${quoteOf(original).split('\n').map((line) => (line === '' ? '>' : `> ${line}`)).join('\n')}`), html: null };
  return { text: checkedLength(joined(text, forwarded(original, draft.attachments, Buffer.byteLength(text)))), html: null };
}

function richBody({ kind, text, attachments }: BodyDraft, original: SourceMessage | null): FinishedBody {
  const own = renderMarkdown(text);
  const ownText = plainOf(own);
  // For example only the definition of a link, which nobody would see.
  if (text.trim() !== '' && ownText.trim() === '') throw new MailtrixError('invalid_input', 'the text shows nothing as Markdown');
  const finished = (rest: string): FinishedBody & { html: string } => { const html = htmlDocument(own + rest); return { html, text: plainOf(html) }; };
  if (!original) return checkedHtml(finished(''));
  if (kind !== 'forward') return checkedHtml(finished(`<div>${textAsHtml(introOf(original))}</div><blockquote>${textAsHtml(quoteOf(original))}</blockquote>`));
  // Characters that HTML has to escape can make the original several times as long.
  for (let used = Buffer.byteLength(ownText); ; used += Math.ceil((LIMITS.draftBodyMaxBytes - used) / 5)) {
    const body = finished(`<div>${textAsHtml(forwarded(original, attachments, used))}</div>`);
    if (fits(body) || LIMITS.draftBodyMaxBytes - used < 1000) return checkedHtml(body);
  }
}

const fits = ({ text, html }: { text: string; html: string }): boolean => Buffer.byteLength(html) <= LIMITS.messageHtmlMaxBytes && Buffer.byteLength(text) <= LIMITS.draftBodyMaxBytes;
function checkedHtml(body: { text: string; html: string }): FinishedBody {
  if (!fits(body)) throw new MailtrixError('invalid_input', 'the message is too long');
  if (!isCleanDocument(body.html)) throw new MailtrixError('invalid_input', 'the text cannot be written as clean HTML');
  return body;
}

/** The original of a forward, shortened to what `used` bytes of other text leave room for, and a note about the attachments that do not go with it. */
function forwarded(source: SourceMessage, attached: BodyDraft['attachments'], used: number): string {
  const head = forwardHead(source);
  const omitted = omittedNames(source, attached);
  const tail = omitted.length > 0 ? `[Attachments that are not included: ${listed(omitted)}]` : '';
  // Room for the note about the missing characters and the empty lines between the parts.
  const room = LIMITS.draftBodyMaxBytes - used - Buffer.byteLength(head) - Buffer.byteLength(tail) - 200;
  return joined(head, shortened(source.bodyText, room), tail);
}

/** By place, because names can be equal or can have been changed. */
export function omittedNames(source: Pick<SourceMessage, 'attachments'>, attached: BodyDraft['attachments']): string[] {
  const included = new Set(attached.flatMap(({ origin, source_position }) => (origin === 'original' && source_position !== null ? [source_position] : [])));
  return source.attachments.filter((_, position) => !included.has(position));
}

function checkedLength(body: string): string {
  if (Buffer.byteLength(body) > LIMITS.draftBodyMaxBytes) throw new MailtrixError('invalid_input', 'the message is too long');
  return body;
}

const joined = (...parts: string[]): string => cleanText(parts.filter((part) => part !== '').join('\n\n'));

const introOf = (source: SourceMessage): string => `On ${dateOf(source)}, ${senderOf(source)} wrote:`;
const quoteOf = (source: SourceMessage): string => shortened(source.bodyMain, LIMITS.draftQuoteMaxBytes);

function forwardHead(source: SourceMessage): string {
  return [
    '---------- Forwarded message ----------', `From: ${senderOf(source)}`, `Date: ${dateOf(source)}`, `Subject: ${cleanLine(source.subject)}`,
    `To: ${listed(source.to)}`, ...(source.cc.length > 0 ? [`Cc: ${listed(source.cc)}`] : []),
  ].join('\n');
}

function shortened(original: string, maxBytes: number): string {
  const { text, missing } = cutBytes(cleanText(original).trim(), maxBytes);
  return missing === 0 ? text : `${text}\n[${missing} more characters of the original are not included]`;
}

const dateOf = ({ sentAt, receivedAt }: SourceMessage): string => `${new Date(sentAt ?? receivedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function senderOf({ fromName, fromAddress }: SourceMessage): string {
  const name = cleanLine(fromName ?? '', NAME_CHARS);
  const address = cleanLine(fromAddress ?? '', NAME_CHARS);
  if (address === '') return name || 'an unknown sender';
  return name === '' ? address : `${name} <${address}>`;
}

function listed(values: readonly string[]): string {
  const more = values.length - LISTED;
  return values.slice(0, LISTED).map((value) => cleanLine(value, NAME_CHARS) || '(no name)').join(', ') + (more > 0 ? ` and ${more} more` : '');
}
