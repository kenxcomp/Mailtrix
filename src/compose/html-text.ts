import { safeHref, type Element, type Node } from './html-allowlist.ts';
import { StyledText } from './styled-text.ts';
import { cleanText, GAP } from './text.ts';

const BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'ul', 'ol', 'li', 'blockquote', 'div', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'hr']);

/** Marks of `styledText`. */
export const MARKS = { bold: 1, italic: 2, strikethrough: 4, code: 8, quote: 16 } as const;
const ELEMENT_MARKS: Readonly<Record<string, number>> = {
  strong: MARKS.bold, em: MARKS.italic, s: MARKS.strikethrough, code: MARKS.code, pre: MARKS.code, blockquote: MARKS.quote, th: MARKS.bold,
  h1: MARKS.bold, h2: MARKS.bold, h3: MARKS.bold, h4: MARKS.bold, h5: MARKS.bold, h6: MARKS.bold,
};

/** What a reader without HTML sees. Every address that a link opens is written out. */
export const readableText = (nodes: readonly Node[]): string => styledText(nodes).text;

/** The same with the styles that the HTML gives to it. */
export function styledText(nodes: readonly Node[]): StyledText {
  const read = StyledText.join(blockLines(nodes), '\n').replace(/\u00a0/g, ' ').replace(/[^\S\n]+$/gm, '').replace(GAP, '\n\n\n');
  const text = cleanText(read.text);
  // The nodes hold clean text already. If that were ever wrong, the text counts and not its styles.
  return text === read.text ? read : new StyledText(text);
}

const plain = (text: string) => new StyledText(text);
const marked = (element: Element, text: StyledText): StyledText => { const mark = ELEMENT_MARKS[element.name]; return mark === undefined ? text : text.marked(mark); };

/** The lines of blocks one below the other. Loose text and a `div` have no empty line after them. */
function blockLines(nodes: readonly Node[]): StyledText[] {
  const lines: StyledText[] = [];
  let run: Node[] = [];
  let isTight = true;
  const add = (added: StyledText[], tight: boolean) => {
    if (added.length === 0) return;
    if (lines.length > 0 && !isTight) lines.push(plain(''));
    for (const line of added) lines.push(line);
    isTight = tight;
  };
  const endRun = () => {
    const text = inlineText(run);
    run = [];
    if (text.text !== '') add(text.split('\n'), true);
  };
  for (const node of nodes) {
    if (typeof node === 'string' || !BLOCKS.has(node.name)) { run.push(node); continue; }
    endRun();
    add(linesOf(node).map((line) => marked(node, line)), node.name === 'div');
  }
  endRun();
  return lines;
}

function linesOf(element: Element): StyledText[] {
  const { name, children, attributes } = element;
  switch (name) {
    case 'hr': return [plain('---')];
    case 'pre': return literalText(children).replace(/\n$/g, '').split('\n');
    case 'blockquote': return blockLines(children).map((line) => (line.text === '' ? plain('>') : StyledText.join([plain('> '), line])));
    case 'ul': case 'ol': return listLines(children, name === 'ul' ? null : Number(attributes['start'] ?? 1));
    case 'table': return rowsOf(children).map((row) => StyledText.join(elementsOf(row.children).map((cell) => marked(cell, StyledText.join(blockLines(cell.children).filter((line) => line.text !== ''), ' '))), ' | '));
    default: return blockLines(children);
  }
}

const elementsOf = (nodes: readonly Node[]): Element[] => nodes.filter((node) => typeof node !== 'string');
const rowsOf = (nodes: readonly Node[]): Element[] => elementsOf(nodes).flatMap((element) => (element.name === 'tr' ? [element] : rowsOf(element.children)));

function listLines(nodes: readonly Node[], first: number | null): StyledText[] {
  const items = elementsOf(nodes);
  const isLoose = items.some(({ children }) => children.some((child) => typeof child !== 'string' && child.name === 'p'));
  return items.flatMap(({ children }, index) => {
    const mark = first === null ? '- ' : `${first + index}. `;
    const lines = blockLines(children);
    const written = lines.length === 0 ? [plain(mark.trimEnd())] : lines.map((line, i) => (i === 0 ? StyledText.join([plain(mark), line]) : line.text === '' ? line : StyledText.join([plain(' '.repeat(mark.length)), line])));
    return isLoose && index > 0 ? [plain(''), ...written] : written;
  });
}

/** White space collapses as in a browser. Only a hard space stays as it is. */
function inlineText(nodes: readonly Node[]): StyledText {
  const joined = StyledText.join(nodes.map((node) => {
    if (typeof node === 'string') return plain(node.replace(/[ \t\n\f\r]+/g, ' '));
    if (node.name === 'br') return plain('\n');
    const inner = inlineText(node.children);
    // The space around a word can be inside of its element.
    const outer = (text: StyledText) => { const all = literalText(node.children).text; return StyledText.join([plain(/^\s/.test(all) ? ' ' : ''), marked(node, text), plain(/\s$/.test(all) ? ' ' : '')]); };
    if (node.name === 'a') return outer(linkText(inner, node.attributes['href']!));
    // Without the marks, a text that was struck out would count.
    return node.name === 's' && inner.text !== '' ? outer(StyledText.join([plain('~~'), inner, plain('~~')])) : outer(inner);
  }));
  return joined.replace(/ *\n */g, '\n').replace(/ {2,}/g, ' ').replace(/^ +| +$/g, '');
}

function linkText(inner: StyledText, href: string): StyledText {
  const text = inner.replace(/\n/g, ' ');
  return text.text === '' || safeHref(text.text) === href || `mailto:${text.text}` === href ? plain(href) : StyledText.join([text, plain(` (${href})`)]);
}

const literalText = (nodes: readonly Node[]): StyledText => StyledText.join(nodes.map((node) => {
  if (typeof node === 'string') return plain(node);
  if (node.name === 'br') return plain('\n');
  const inner = literalText(node.children);
  return node.name === 'a' ? linkText(inner, node.attributes['href']!) : marked(node, node.name === 's' && inner.text !== '' ? StyledText.join([plain('~~'), inner, plain('~~')]) : inner);
}));

/** Every link with the text that a reader sees in its place. */
export function linksOf(nodes: readonly Node[]): { href: string; text: string }[] {
  return elementsOf(nodes).flatMap((element) => (element.name === 'a' ? [{ href: element.attributes['href']!, text: inlineText(element.children).text.replaceAll('\n', ' ') }] : linksOf(element.children)));
}
