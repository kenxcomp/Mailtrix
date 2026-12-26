import { LIMITS } from '../domain/contracts/limits.ts';
import type { DraftKind } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { SourceMessage } from './source.ts';
import { cleanLine, cleanText, cutBytes } from './text.ts';

/** For the names and addresses of the original, which have no limit of their own. */
const LISTED = 50;
const NAME_CHARS = 200;

/** The finished text: the own one, then the quote of an answer or the original of a forward. */
export function finishedBody(kind: DraftKind, text: string, includeQuote: boolean, source: SourceMessage | null): string {
  if (!source || kind === 'new' || (kind !== 'forward' && !includeQuote)) return text;
  if (kind !== 'forward') return joined(text, quote(source));
  const head = forwardHead(source);
  const tail = source.attachments.length > 0 ? `[Attachments that are not included: ${listed(source.attachments)}]` : '';
  // Room for the note about the missing characters and the empty lines between the parts.
  const room = LIMITS.draftBodyMaxBytes - Buffer.byteLength(text) - Buffer.byteLength(head) - Buffer.byteLength(tail) - 200;
  return checkedLength(joined(text, head, shortened(source.bodyText, room), tail));
}

function checkedLength(body: string): string {
  if (Buffer.byteLength(body) > LIMITS.draftBodyMaxBytes) throw new MailtrixError('invalid_input', 'the message is too long');
  return body;
}

const joined = (...parts: string[]): string => cleanText(parts.filter((part) => part !== '').join('\n\n'));

function quote(source: SourceMessage): string {
  const main = shortened(source.bodyMain, LIMITS.draftQuoteMaxBytes);
  return `On ${dateOf(source)}, ${senderOf(source)} wrote:\n${main.split('\n').map((line) => (line === '' ? '>' : `> ${line}`)).join('\n')}`;
}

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
