import { Parser } from 'htmlparser2';
import { sanitize } from '../content/boundary.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { parseAddress } from './address.ts';

/** HTML of the allowlist of plan 4A, section 6.6, as a tree. Elements stand only where a parser leaves them on a second reading. */
export interface Element { name: string; attributes: Record<string, string>; children: Node[] }
export type Node = Element | string;

const INLINE = new Set(['strong', 'em', 's', 'code', 'a']);
/** They hold text and inline elements only. */
const LEAVES = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre']);
const LISTS = new Set(['ul', 'ol']);
const CONTAINERS = new Set([...LISTS, 'blockquote', 'div', 'table']);
/** Each of them stands directly in one of these. */
const TABLE_PARTS: Record<string, { inside: ReadonlySet<string>; ends: ReadonlySet<string> }> = {
  thead: { inside: new Set(['table']), ends: new Set(['td', 'th', 'tr', 'thead', 'tbody']) },
  tbody: { inside: new Set(['table']), ends: new Set(['td', 'th', 'tr', 'thead', 'tbody']) },
  tr: { inside: new Set(['table', 'thead', 'tbody']), ends: new Set(['td', 'th', 'tr']) },
  td: { inside: new Set(['tr']), ends: new Set(['td', 'th']) },
  th: { inside: new Set(['tr']), ends: new Set(['td', 'th']) },
};
/** Of a table, but not a cell: nothing that a reader sees may stand directly in them. */
const FRAMES = new Set(['table', 'thead', 'tbody', 'tr']);
const VOID = new Set(['br', 'hr']);
/** Their content is no text for a reader. */
const SKIPPED = new Set(['script', 'style', 'template', 'title', 'iframe', 'noframes', 'noembed', 'object', 'svg', 'math', 'textarea', 'select']);
/** The parser gets slow with more open elements than any honest text has. */
const MAX_OPEN = 1000;

/** A complete `https:`, `http:` or `mailto:` address in the form in which it is written, or null for everything else. */
export function safeHref(value: string): string | null {
  const text = sanitize(value).trim();
  const mail = /^mailto:([^?#]*)/i.exec(text)?.[1];
  if (mail !== undefined) {
    const address = parseAddress(decoded(mail));
    return address === null || /[%?#&]/.test(address) ? null : `mailto:${address}`;
  }
  if (!/^https?:\/\/[^/\\?#]/i.test(text) || /[\s\\]/.test(text)) return null;
  const url = URL.parse(text);
  if (url === null || url.username !== '' || url.password !== '' || /^[^/]*\/\/[^/?#]*@/.test(text)) return null;
  // The root needs no slash that the author has not written.
  return url.href === `${text}/` ? text : url.href;
}

function decoded(value: string): string {
  try { return decodeURIComponent(value); } catch { return ''; }
}

/** Reads any HTML and keeps what the allowlist knows. The text of other elements stays, except where it is not for a reader. */
export function readAllowed(html: string): Node[] {
  const builder = new Builder();
  const parser = new Parser({
    onopentag: (name, attributes) => builder.open(name, attributes), ontext: (text) => builder.text(text), onclosetag: () => builder.close(),
  }, { decodeEntities: true });
  parser.write(html);
  parser.end();
  return builder.finish();
}

class Builder {
  readonly #root: Element = { name: '', attributes: {}, children: [] };
  /** Written and not closed yet. The first is the root. */
  readonly #open: Element[] = [this.#root];
  /** One entry for each open element of the input: what was written for it. */
  readonly #input: (Element | 'skipped' | null)[] = [];
  #text = '';

  get #top(): Element { return this.#open.at(-1)!; }

  open(name: string, attributes: Record<string, string>): void {
    if (this.#input.length >= MAX_OPEN) throw new MailtrixError('invalid_input', 'the text is nested too deeply');
    if (this.#input.at(-1) === 'skipped' || SKIPPED.has(name)) { this.#input.push('skipped'); return; }
    this.#flush();
    this.#input.push(this.#start(name, attributes));
  }
  close(): void {
    const written = this.#input.pop();
    if (written === 'skipped') return;
    this.#flush();
    // It may have been closed already, by an element that cannot stand in it.
    if (written && this.#open.includes(written)) while (this.#open.pop() !== written);
  }
  text(value: string): void { if (this.#input.at(-1) !== 'skipped') this.#text += value; }
  finish(): Node[] { this.#flush(); return this.#root.children; }

  #flush(): void {
    const text = sanitize(this.#text);
    this.#text = '';
    if (text === '') return;
    if (/\S/.test(text) && !this.#makeRoom()) return;
    const { children } = this.#top;
    const last = children.at(-1);
    if (typeof last === 'string') children[children.length - 1] = last + text; else children.push(text);
  }

  /** Whether text or an element can stand at this place, if need be in a new item of a list. */
  #makeRoom(): boolean {
    if (LISTS.has(this.#top.name)) return this.#push({ name: 'li', attributes: {}, children: [] }) !== null;
    return !FRAMES.has(this.#top.name);
  }

  #start(name: string, given: Record<string, string>): Element | null {
    const attributes = attributesOf(name, given);
    if (attributes === null) return null;
    const element = { name, attributes, children: [] };
    if (INLINE.has(name) || name === 'br') return (name === 'a' && this.#open.some((open) => open.name === 'a')) || !this.#makeRoom() ? null : this.#push(element);
    while (INLINE.has(this.#top.name) || LEAVES.has(this.#top.name)) this.#open.pop();
    if (name === 'li') {
      if (this.#top.name === 'li') this.#open.pop();
      return LISTS.has(this.#top.name) ? this.#push(element) : null;
    }
    const part = Object.hasOwn(TABLE_PARTS, name) ? TABLE_PARTS[name] : undefined;
    if (part) {
      while (part.ends.has(this.#top.name)) this.#open.pop();
      return part.inside.has(this.#top.name) ? this.#push(element) : null;
    }
    return this.#makeRoom() ? this.#push(element) : null;
  }

  /** Below the greatest depth only the text goes on. */
  #push(element: Element): Element | null {
    if (this.#open.length > LIMITS.htmlMaxDepth) return null;
    this.#top.children.push(element);
    if (VOID.has(element.name)) return null;
    this.#open.push(element);
    return element;
  }
}

/** Null for an element that is not written. */
function attributesOf(name: string, given: Record<string, string>): Record<string, string> | null {
  if (name === 'a') {
    const href = safeHref(given['href'] ?? '');
    return href === null ? null : { href };
  }
  if (name === 'ol') return /^\d{1,9}$/.test(given['start'] ?? '') && Number(given['start']) !== 1 ? { start: String(Number(given['start'])) } : {};
  if (name === 'td' || name === 'th') return ['left', 'center', 'right'].includes(given['align'] ?? '') ? { align: given['align']! } : {};
  return INLINE.has(name) || LEAVES.has(name) || CONTAINERS.has(name) || VOID.has(name) || name === 'li' || Object.hasOwn(TABLE_PARTS, name) ? {} : null;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const escapeHtml = (text: string): string => text.replace(/[&<>]/g, (char) => ENTITIES[char]!);

export function writeHtml(nodes: readonly Node[]): string {
  return nodes.map((node) => {
    if (typeof node === 'string') return escapeHtml(node);
    const attributes = Object.entries(node.attributes).map(([name, value]) => ` ${name}="${value.replace(/[&<>"]/g, (char) => ENTITIES[char]!)}"`).join('');
    return `<${node.name}${attributes}>${VOID.has(node.name) ? '' : `${writeHtml(node.children)}</${node.name}>`}`;
  }).join('');
}
