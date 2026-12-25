import { Parser } from 'htmlparser2';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { ParsedLink } from '../domain/types.ts';
import { ownVisibility } from './styles.ts';

export interface HtmlText {
  text: string;
  links: ParsedLink[];
  hiddenTextRemoved: boolean;
  /** Parsing stopped at the depth limit. */
  tooDeep: boolean;
  /** Something was left out because of another limit. */
  cut: boolean;
}

export const MAX_LINKS = 2000;
const MAX_LINK_TEXT = 1000;
const MAX_QUOTE_DEPTH = 10;
const MAX_OUTPUT_CHARS = 2 * LIMITS.htmlMaxBytes;

/** Never rendered as text by a mail client, so removing them is not a signal. */
const NOT_TEXT = new Set(['script', 'style', 'template', 'title', 'iframe', 'noframes', 'noembed']);
const PARAGRAPH = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'dl', 'pre', 'table', 'hr']);
const BLOCK = new Set([
  'div', 'li', 'tr', 'dt', 'dd', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav', 'address',
  'center', 'fieldset', 'form', 'figure', 'figcaption', 'caption', 'details', 'summary', 'body', 'thead', 'tbody', 'tfoot',
]);

interface Frame { name: string; skip: boolean; hidden: boolean; zeroFont: boolean; invisible: boolean; quote: boolean; pre: boolean; link: ParsedLink | null }

/** Thrown to stop the parser: only leaving it entirely avoids the cost of extreme nesting. */
class DepthLimit extends Error {}

/** Streams HTML into readable text. Builds no tree and loads nothing. */
export function htmlToText(html: string): HtmlText {
  const out = new TextBuilder();
  const result: HtmlText = { text: '', links: [], hiddenTextRemoved: false, tooDeep: false, cut: false };
  const stack: Frame[] = [];
  let base: string | null = null;

  const addLink = (href: string | undefined): ParsedLink | null => {
    const value = href?.trim();
    if (!value) return null;
    if (result.links.length >= MAX_LINKS) { result.cut = true; return null; }
    const link = { href: base === null ? value : (URL.parse(value, base)?.href ?? value), text: '' };
    result.links.push(link);
    return link;
  };

  const parser = new Parser({
    onopentag(name, attributes) {
      if (stack.length >= LIMITS.htmlMaxDepth) throw new DepthLimit();
      const parent = stack.at(-1);
      const own = ownVisibility(attributes);
      const frame: Frame = {
        name,
        skip: NOT_TEXT.has(name) || (parent?.skip ?? false),
        hidden: own.hidden || (parent?.hidden ?? false),
        zeroFont: own.zeroFont ?? parent?.zeroFont ?? false,
        invisible: own.invisible ?? parent?.invisible ?? false,
        quote: name === 'blockquote', pre: name === 'pre' || (parent?.pre ?? false), link: null,
      };
      if (name === 'base' && base === null && attributes['href']) base = URL.canParse(attributes['href']) ? attributes['href'] : null;
      if (name === 'a' || name === 'area') frame.link = addLink(attributes['href']);
      if (name === 'form') addLink(attributes['action']);
      stack.push(frame);
      if (!isShown(frame)) return;
      if (name === 'br') out.lineBreak();
      else if (PARAGRAPH.has(name)) out.separate(2);
      else if (BLOCK.has(name)) out.separate(1);
      else if (name === 'td' || name === 'th') out.space();
      if (frame.quote) out.quoteDepth += 1;
      if (name === 'li') out.write('- ');
    },
    ontext(data) {
      const frame = stack.at(-1);
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        const link = stack[i]!.link;
        if (link) { if (link.text.length < MAX_LINK_TEXT) link.text += data.slice(0, MAX_LINK_TEXT); break; }
      }
      if (frame?.skip) return;
      // A browser moves text that stands directly in the head into the page.
      if (frame && (!isShown(frame) || frame.name === 'head')) {
        if (/[^\s\u00a0\u200b-\u200f\u2060\ufeff\u00ad\u034f\u2007]/.test(data)) result.hiddenTextRemoved = true;
        return;
      }
      if (frame?.pre) out.writePreformatted(data);
      else out.write(data);
    },
    onclosetag(name) {
      const frame = stack.pop();
      if (!frame || !isShown(frame)) return;
      if (frame.quote) { out.separate(2); out.quoteDepth -= 1; }
      if (PARAGRAPH.has(name)) out.separate(2);
      else if (BLOCK.has(name)) out.separate(1);
    },
  }, { decodeEntities: true });

  try {
    parser.write(html);
    parser.end();
  } catch (error) {
    if (!(error instanceof DepthLimit)) throw error;
    result.tooDeep = true;
  }
  result.text = out.finish();
  result.cut ||= out.full;
  return result;
}

function isShown(frame: Frame): boolean { return !(frame.skip || frame.hidden || frame.zeroFont || frame.invisible); }

/** Collapses white space like a browser and prefixes quoted lines with `> `. */
class TextBuilder {
  quoteDepth = 0;
  full = false;
  #parts: string[] = [];
  #length = 0;
  #breaks = 0;
  #space = false;
  #empty = true;
  #lineStart = true;

  write(text: string): void {
    const collapsed = text.replace(/[ \t\r\n\f\u00a0]+/g, ' ');
    if (collapsed === '') return;
    if (collapsed.startsWith(' ')) this.#space = true;
    const body = collapsed.trim();
    if (body === '') return;
    this.#startLine();
    if (this.#space && !this.#lineStart) this.#push(' ');
    this.#push(body);
    this.#lineStart = false;
    this.#space = collapsed.endsWith(' ');
  }
  writePreformatted(text: string): void {
    text.split('\n').forEach((line, index) => {
      if (index > 0) this.lineBreak();
      if (line === '') return;
      this.#startLine();
      this.#push(line);
      this.#lineStart = false;
    });
    this.#space = false;
  }
  space(): void { this.#space = true; }
  lineBreak(): void { this.#breaks = Math.min(this.#breaks + 1, 3); this.#space = false; }
  separate(breaks: number): void { this.#breaks = Math.max(this.#breaks, breaks); this.#space = false; }
  finish(): string { return this.#parts.join(''); }

  #startLine(): void {
    const prefix = '> '.repeat(Math.min(this.quoteDepth, MAX_QUOTE_DEPTH));
    if (this.#empty) this.#push(prefix);
    else if (this.#breaks > 0) {
      this.#push('\n'.repeat(this.#breaks) + prefix);
      this.#lineStart = true;
    }
    this.#breaks = 0;
    this.#empty = false;
  }
  #push(text: string): void {
    if (text === '') return;
    if (this.#length + text.length > MAX_OUTPUT_CHARS) { this.full = true; return; }
    this.#parts.push(text);
    this.#length += text.length;
  }
}
