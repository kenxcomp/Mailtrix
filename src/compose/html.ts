import { LIMITS } from '../domain/contracts/limits.ts';
import { escapeHtml, readAllowed, writeHtml } from './html-allowlist.ts';
import type { StyledText } from './styled-text.ts';
import { linksOf, readableText, styledText } from './html-text.ts';

const START = '<!DOCTYPE html>\n<html><head><meta charset="utf-8"></head><body>\n';
const END = '</body></html>\n';

/**
 * Writes HTML anew from the allowlist of plan 4A, section 6.6. Applied to its own result it changes nothing. Pure, and
 * used by the MCP process too.
 */
export const cleanHtml = (html: string): string => writeHtml(readAllowed(html));

/** The complete document that is sent, made of one piece of clean HTML or several. */
export const htmlDocument = (content: string): string => `${START}${content}${END}`;

const contentOf = (html: string): string | null => (html.startsWith(START) && html.endsWith(END) && html.length >= START.length + END.length ? html.slice(START.length, -END.length) : null);

/** Whether a stored HTML part is a document of `htmlDocument` whose content the allowlist would not change. */
export function isCleanDocument(html: string): boolean {
  const content = contentOf(html);
  if (content === null || Buffer.byteLength(html) > LIMITS.messageHtmlMaxBytes) return false;
  try { return cleanHtml(content) === content; } catch { return false; }
}

/** The plain part of a message, a pure function of its HTML part. Every link target is written out. */
export const plainOf = (html: string): string => readableText(readAllowed(contentOf(html) ?? html));
/** The same with its styles. The text is always the same as that of `plainOf`. */
export const styledOf = (html: string): StyledText => styledText(readAllowed(contentOf(html) ?? html));

/** The links of a stored HTML part and what they show. */
export const documentLinks = (html: string): { href: string; text: string }[] => linksOf(readAllowed(contentOf(html) ?? html));

/** Text that is not the author's, such as a quote, line by line and without any markup. */
export const textAsHtml = (text: string): string => text.split('\n')
  .map((line) => escapeHtml(line.replaceAll('\t', '    ').replace(/^ | {2,}/g, (run) => '\u00a0'.repeat(run.length)))).join('<br>\n');
