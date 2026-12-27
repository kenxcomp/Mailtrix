import { cutUnits } from '../content/boundary.ts';
import type { ChatBotKind } from '../domain/contracts/chat-names.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { flatSpans } from './styles.ts';
import type { Span } from './styled-body.ts';
import type { Block, ChatMessage } from './transport.ts';

/** Telegram drops the styles beyond this number without a word, and with them the fixed width that keeps an address inactive. */
const ENTITIES_MAX = 100;
/** A line without an end is cut here. At most six bytes stand for one unit in JSON, so it fits into any part. */
const FEISHU_LINE_CHARS = 3_000;
/** So many styles of one line fit beside its longest text. */
const FEISHU_LINE_SPANS = 36;
/** What a paragraph and its style cost at most as JSON of a post. */
const NODE_BYTES = 90;

interface Line { from: number; to: number; spans: number }

/**
 * Splits a preview into messages that each service takes whole, between lines wherever that is possible, and writes the code
 * below the last one. Null if it needs more than the allowed number: nothing is ever left out.
 */
export const previewParts = (message: ChatMessage, kind: ChatBotKind, codeLine: string): ChatMessage[] | null => split(message, kind, codeLine);
/** The same for an answer that nobody has to confirm. */
export const answerParts = (message: ChatMessage, kind: ChatBotKind): ChatMessage[] | null => split(message, kind, null);

function split(message: ChatMessage, kind: ChatBotKind, last: string | null): ChatMessage[] | null {
  const codeLine = last ?? '';
  const room = kind === 'telegram' ? LIMITS.previewPartMaxChars - codeLine.length - 1 : LIMITS.previewPartMaxBytes - codeLine.length - 2 * NODE_BYTES;
  // Far too long texts are not measured line by line.
  if (message.reduce((sum, { text }) => sum + text.length, 0) > LIMITS.previewPartsMax * LIMITS.previewPartMaxBytes) return null;
  const parts: Block[][] = [];
  let part: Block[] = [];
  let used = 0;
  let entities = 0;
  const next = () => { parts.push(part); part = []; used = 0; entities = 0; };
  for (const block of message) {
    const spans = block.kind === 'text' ? flatSpans(block.text, block.spans ?? []) : [];
    let open: { from: number; to: number } | null = null;
    const close = () => { if (open) part.push(pieceOf(block, spans, open.from, open.to)); open = null; };
    for (const line of kind === 'telegram' ? linesOf(block, spans, room, ENTITIES_MAX) : linesOf(block, spans, FEISHU_LINE_CHARS, FEISHU_LINE_SPANS)) {
      const cost = kind === 'telegram' ? line.to - line.from + 1 : Buffer.byteLength(JSON.stringify(block.text.slice(line.from, line.to))) + NODE_BYTES * (1 + 2 * line.spans);
      const marks = () => (block.kind === 'code' ? (open ? 0 : 1) : line.spans);
      if (used > 0 && (used + cost > room + (kind === 'telegram' ? 1 : 0) || (kind === 'telegram' && entities + marks() > ENTITIES_MAX))) { close(); next(); }
      used += cost;
      // Anew: a block in fixed width that goes on in the next part is one more there.
      entities += marks();
      open = { from: (open as { from: number } | null)?.from ?? line.from, to: line.to };
    }
    close();
  }
  parts.push([...part, ...(last === null ? [] : [{ kind: 'text', text: last } as const])]);
  return parts.length > LIMITS.previewPartsMax ? null : parts;
}

/** The lines of a block, one that is too long or has too many styles in pieces. `spans`: how many styles touch it. */
function linesOf({ text }: Block, spans: readonly Span[], maxChars: number, maxSpans: number): Line[] {
  const lines: Line[] = [];
  let first = 0;
  let from = 0;
  for (const whole of text.split('\n')) {
    let rest = whole;
    do {
      let to = from + cutUnits(rest, maxChars).length;
      while (first < spans.length && spans[first]!.start + spans[first]!.length <= from && spans[first]!.start < from) first += 1;
      let touching = 0;
      for (let at = first; at < spans.length && spans[at]!.start < to; at += 1) {
        if (spans[at]!.start + spans[at]!.length <= from) continue;
        // Never at `from`: far fewer styles than this can stand at one place.
        if (touching === maxSpans) { to = spans[at]!.start; break; }
        touching += 1;
      }
      lines.push({ from, to, spans: touching });
      rest = rest.slice(to - from);
      from = to;
    } while (rest !== '');
    from += 1;
  }
  return lines;
}

function pieceOf(block: Block, spans: readonly Span[], from: number, to: number): Block {
  const text = block.text.slice(from, to);
  if (block.kind === 'code') return { kind: 'code', text };
  const within = spans.flatMap(({ style, start, length }) => {
    const at = Math.max(start, from);
    const end = Math.min(start + length, to);
    return end > at ? [{ style, start: at - from, length: end - at }] : [];
  });
  return { kind: 'text', text, ...(within.length === 0 ? {} : { spans: within }) };
}
