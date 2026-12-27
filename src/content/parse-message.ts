import { MailParser, type AttachmentStream, type HeaderLines, type Headers, type MessageText } from 'mailparser';
import { LIMITS } from '../domain/contracts/limits.ts';
import { untrustedText } from '../domain/text.ts';
import type { ParsedAttachment, ParsedLink } from '../domain/types.ts';
import { sanitize, singleLine } from './boundary.ts';
import { readHeaders } from './headers.ts';
import { htmlToText, MAX_LINKS } from './html.ts';
import { unreadableMessage, type ParsedMail } from './message.ts';
import { scanMime } from './mime-structure.ts';
import { stripQuotes } from './quotes.ts';

export const MAX_ATTACHMENTS = 200;
const MAX_FILENAME_CHARS = 1000;
const OPTIONS = { skipHtmlToText: true, checksumAlgo: false } as unknown as ConstructorParameters<typeof MailParser>[0];

/** The headers alone. Safe to use when reading the body fails or never ends. */
export async function parseHeaders(source: Buffer): Promise<ParsedMail> {
  const result = unreadableMessage();
  const end = /\r?\n\r?\n/.exec(source.toString('latin1', 0, Math.min(source.length, 1024 * 1024)));
  const block = Buffer.concat([source.subarray(0, end ? end.index : source.length), Buffer.from('\r\n\r\n')]);
  const { headers, lines } = await readParts(block);
  return { ...result, ...readHeaders(headers, lines) };
}

/** Completes `base`, the result of `parseHeaders`, with everything from the body. */
export async function parseBody(source: Buffer, complete: boolean, base: ParsedMail): Promise<ParsedMail> {
  const structure = scanMime(source);
  const parts = await readParts(source);
  const html = parts.html === null ? null : htmlToText(cutBytes(parts.html, LIMITS.htmlMaxBytes));
  const htmlCut = parts.html !== null && Buffer.byteLength(parts.html) > LIMITS.htmlMaxBytes;

  const fromHtml = sanitize(html?.text ?? '').trim();
  const full = fromHtml !== '' ? fromHtml : tidy(sanitize(parts.text));
  const bodyText = cutBytes(full, LIMITS.storedTextMaxBytes);
  const links = collectLinks(html?.links ?? [], [full, parts.html === null ? '' : parts.text]);

  const failed = structure.malformed || (complete && structure.unterminated) || parts.failed || (html?.tooDeep ?? false);
  const limited = htmlCut || (html?.cut ?? false) || bodyText.length < full.length || links.cut || parts.attachmentsCut;
  const unchecked = failed || limited ? 'content' : complete ? 'none' : structure.endsInAttachment ? 'attachments' : 'content';
  const attachments = parts.attachments;
  // The size of an attachment that was cut is not known.
  if (!complete && structure.endsInAttachment && attachments.length > 0) attachments[attachments.length - 1]!.size = null;
  return {
    ...base,
    status: failed ? 'failed' : unchecked === 'none' ? 'ok' : 'partial',
    bodyText: untrustedText(bodyText), bodyMain: untrustedText(stripQuotes(bodyText)),
    hiddenTextRemoved: html?.hiddenTextRemoved ?? false,
    unchecked, links: links.all, attachments,
  };
}

export interface Parts {
  headers: Headers; lines: HeaderLines; text: string; html: string | null; attachments: ParsedAttachment[];
  attachmentsCut: boolean; failed: boolean;
  /** Pieces of the attachments that `keep` asked for, by place. */
  contents: Map<number, Buffer[]>;
}
/** Asked once for each attachment. The answer gets every piece and says whether to keep it; null for an attachment that nobody wants. */
export type Keep = (position: number) => ((piece: Buffer) => boolean) | null;

export function readParts(source: Buffer, keep: Keep = () => null): Promise<Parts> {
  return new Promise((resolve) => {
    const parts: Parts = { headers: new Map(), lines: [] as unknown as HeaderLines, text: '', html: null, attachments: [], attachmentsCut: false, failed: false, contents: new Map() };
    let position = 0;
    const parser = new MailParser(OPTIONS);
    parser.on('headers', (headers) => { parts.headers = headers; });
    parser.on('headerLines', (lines) => { parts.lines = lines; });
    parser.on('data', (data: AttachmentStream | MessageText) => {
      if (data.type === 'text') {
        parts.text = typeof data.text === 'string' ? data.text : '';
        parts.html = typeof data.html === 'string' && data.html.trim() !== '' ? data.html : null;
        return;
      }
      const attachment = readAttachment(data);
      if (parts.attachments.length < MAX_ATTACHMENTS) parts.attachments.push(attachment);
      else parts.attachmentsCut = true;
      // The content is only counted, except for the places that somebody asked for.
      const wants = keep(position);
      const pieces: Buffer[] = [];
      if (wants) parts.contents.set(position, pieces);
      position += 1;
      let size = 0;
      const release = () => data.release?.();
      const stream = data.content as NodeJS.ReadableStream;
      stream.on('data', (chunk: Buffer) => { size += chunk.length; if (wants?.(chunk)) pieces.push(chunk); });
      stream.on('error', () => { parts.failed = true; release(); });
      stream.on('end', () => { attachment.size = size; release(); });
    });
    parser.on('error', () => { parts.failed = true; resolve(parts); });
    parser.on('end', () => resolve(parts));
    parser.end(source);
  });
}

function readAttachment(data: AttachmentStream): ParsedAttachment {
  const raw = typeof data.filename === 'string' && data.filename !== '' ? data.filename.slice(0, MAX_FILENAME_CHARS) : null;
  const declared = (data.headers?.get('content-type') as { value?: unknown } | undefined)?.value;
  const type = singleLine(typeof declared === 'string' ? declared : (data.contentType ?? ''), 200).toLowerCase();
  const name = raw === null ? null : singleLine(raw, MAX_FILENAME_CHARS);
  return { filename: name === '' ? null : name, rawFilename: raw, mimeType: type === '' ? null : untrustedText(type), size: null };
}

/** Links of the markup, plus addresses written out in the text, which mail programs make clickable. */
function collectLinks(fromHtml: ParsedLink[], texts: string[]): { all: ParsedLink[]; cut: boolean } {
  const all: ParsedLink[] = fromHtml.map((l) => ({ href: sanitize(l.href), text: singleLine(l.text, 1000) }));
  const seen = new Set(all.map((l) => l.href));
  for (const text of texts) {
    for (const [match] of text.matchAll(/\bhttps?:\/\/[^\s<>"'`]{1,2000}/gi)) {
      const href = match.replace(/[.,;:!?)\]}。，；：！？）】》]+$/u, '');
      if (seen.has(href)) continue;
      if (all.length >= MAX_LINKS) return { all, cut: true };
      seen.add(href);
      all.push({ href, text: href });
    }
  }
  return { all, cut: false };
}

/** Not a `/[ \t]+$/` pattern: that takes quadratic time on a long run of spaces inside a line. */
function tidy(text: string): string { return text.split('\n').map((line) => line.trimEnd()).join('\n').replace(/\n{4,}/g, '\n\n\n').trim(); }

/** Cuts to a number of UTF-8 bytes without splitting a character. */
function cutBytes(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text;
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString('utf8', 0, end);
}
