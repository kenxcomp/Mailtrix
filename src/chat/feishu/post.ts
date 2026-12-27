import type { ChatMessage } from '../transport.ts';
import { flatSpans } from '../styles.ts';
import type { Span, Style } from '../styled-body.ts';

interface TextNode { tag: 'text'; text: string; style?: string[] }
type PostNode = TextNode | { tag: 'code_block'; language: 'TEXT'; text: string };
const NAMES: Partial<Record<Style, string>> = { bold: 'bold', italic: 'italic', strikethrough: 'lineThrough' };

/**
 * The content of a `post`: one paragraph for each line. A post has no style for fixed width inside of a line, so a line that
 * has some becomes a block of its own, in which nothing is active. Nothing here makes an `at`, `a` or `md` node.
 */
export function feishuPost(message: ChatMessage): string {
  const paragraphs: PostNode[][] = [];
  const addCode = (text: string) => {
    const last = paragraphs.at(-1)?.[0];
    if (last?.tag === 'code_block' && isOpen) last.text += `\n${text}`; else paragraphs.push([{ tag: 'code_block', language: 'TEXT', text }]);
  };
  /** Whether the last paragraph is a block to which the next line of the same piece belongs. */
  let isOpen = false;
  for (const block of message) {
    isOpen = false;
    if (block.kind === 'code') { addCode(block.text.toWellFormed()); continue; }
    const spans = flatSpans(block.text, block.spans ?? []);
    let start = 0;
    for (const line of block.text.toWellFormed().split('\n')) {
      const here = spans.filter((span) => span.start < start + line.length && span.start + span.length > start);
      if (here.some(({ style }) => style === 'code')) { addCode(line); isOpen = true; } else { paragraphs.push(nodesOf(line, start, here)); isOpen = false; }
      start += line.length + 1;
    }
  }
  return JSON.stringify({ en_us: { title: '', content: paragraphs } });
}

/** The line in pieces that each have one set of styles. */
function nodesOf(line: string, offset: number, spans: readonly Span[]): TextNode[] {
  const cuts = [...new Set([0, line.length, ...spans.flatMap(({ start, length }) => [start - offset, start + length - offset])])].filter((at) => at >= 0 && at <= line.length).sort((a, b) => a - b);
  const nodes: TextNode[] = [];
  for (const [index, from] of cuts.slice(0, -1).entries()) {
    const style = spans.filter((span) => span.start - offset <= from && span.start + span.length - offset > from).flatMap((span) => NAMES[span.style] ?? []);
    nodes.push({ tag: 'text', text: line.slice(from, cuts[index + 1]), ...(style.length === 0 ? {} : { style }) });
  }
  return nodes.length === 0 ? [{ tag: 'text', text: '' }] : nodes;
}
