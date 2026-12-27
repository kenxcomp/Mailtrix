import { safeHref, type Element, type Node } from './html-allowlist.ts';
import { cleanText } from './text.ts';

const BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'ul', 'ol', 'li', 'blockquote', 'div', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'hr']);

/** What a reader without HTML sees. Every address that a link opens is written out. */
export const readableText = (nodes: readonly Node[]): string => cleanText(blockLines(nodes).join('\n').replaceAll('\u00a0', ' ').replace(/[^\S\n]+$/gm, ''));

/** The lines of blocks one below the other. Loose text and a `div` have no empty line after them. */
function blockLines(nodes: readonly Node[]): string[] {
  const lines: string[] = [];
  let run: Node[] = [];
  let isTight = true;
  const add = (added: string[], tight: boolean) => {
    if (added.length === 0) return;
    if (lines.length > 0 && !isTight) lines.push('');
    for (const line of added) lines.push(line);
    isTight = tight;
  };
  const endRun = () => {
    const text = inlineText(run);
    run = [];
    if (text !== '') add(text.split('\n'), true);
  };
  for (const node of nodes) {
    if (typeof node === 'string' || !BLOCKS.has(node.name)) { run.push(node); continue; }
    endRun();
    add(linesOf(node), node.name === 'div');
  }
  endRun();
  return lines;
}

function linesOf(element: Element): string[] {
  const { name, children, attributes } = element;
  switch (name) {
    case 'hr': return ['---'];
    case 'pre': return literalText(children).replace(/\n$/, '').split('\n');
    case 'blockquote': return blockLines(children).map((line) => (line === '' ? '>' : `> ${line}`));
    case 'ul': case 'ol': return listLines(children, name === 'ul' ? null : Number(attributes['start'] ?? 1));
    case 'table': return rowsOf(children).map((row) => elementsOf(row.children).map((cell) => blockLines(cell.children).filter((line) => line !== '').join(' ')).join(' | '));
    default: return blockLines(children);
  }
}

const elementsOf = (nodes: readonly Node[]): Element[] => nodes.filter((node) => typeof node !== 'string');
const rowsOf = (nodes: readonly Node[]): Element[] => elementsOf(nodes).flatMap((element) => (element.name === 'tr' ? [element] : rowsOf(element.children)));

function listLines(nodes: readonly Node[], first: number | null): string[] {
  const items = elementsOf(nodes);
  const isLoose = items.some(({ children }) => children.some((child) => typeof child !== 'string' && child.name === 'p'));
  return items.flatMap(({ children }, index) => {
    const mark = first === null ? '- ' : `${first + index}. `;
    const lines = blockLines(children);
    const written = lines.length === 0 ? [mark.trimEnd()] : lines.map((line, i) => (i === 0 ? mark + line : line === '' ? '' : ' '.repeat(mark.length) + line));
    return isLoose && index > 0 ? ['', ...written] : written;
  });
}

/** White space collapses as in a browser. Only a hard space stays as it is. */
function inlineText(nodes: readonly Node[]): string {
  const joined = nodes.map((node) => {
    if (typeof node === 'string') return node.replace(/[ \t\n\f\r]+/g, ' ');
    if (node.name === 'br') return '\n';
    const inner = inlineText(node.children);
    // The space around a word can be inside of its element.
    const outer = (text: string) => { const all = literalText(node.children); return `${/^\s/.test(all) ? ' ' : ''}${text}${/\s$/.test(all) ? ' ' : ''}`; };
    if (node.name === 'a') return outer(linkText(inner, node.attributes['href']!));
    // Without the marks, a text that was struck out would count.
    return node.name === 's' && inner !== '' ? outer(`~~${inner}~~`) : outer(inner);
  }).join('');
  return joined.replace(/ *\n */g, '\n').replace(/ {2,}/g, ' ').replace(/^ +| +$/g, '');
}

function linkText(inner: string, href: string): string {
  const text = inner.replaceAll('\n', ' ');
  return text === '' || safeHref(text) === href || `mailto:${text}` === href ? href : `${text} (${href})`;
}

const literalText = (nodes: readonly Node[]): string => nodes.map((node) => {
  if (typeof node === 'string') return node;
  if (node.name === 'br') return '\n';
  const inner = literalText(node.children);
  return node.name === 'a' ? linkText(inner, node.attributes['href']!) : node.name === 's' && inner !== '' ? `~~${inner}~~` : inner;
}).join('');

/** Every link with the text that a reader sees in its place. */
export function linksOf(nodes: readonly Node[]): { href: string; text: string }[] {
  return elementsOf(nodes).flatMap((element) => (element.name === 'a' ? [{ href: element.attributes['href']!, text: inlineText(element.children).replaceAll('\n', ' ') }] : linksOf(element.children)));
}
