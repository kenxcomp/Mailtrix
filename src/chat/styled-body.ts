import { styledOf } from '../compose/html.ts';
import { MARKS } from '../compose/html-text.ts';

export const STYLES = ['bold', 'italic', 'strikethrough', 'code', 'quote'] as const;
export type Style = (typeof STYLES)[number];
/** `start` and `length` count UTF-16 units of the text. */
export interface Span { style: Style; start: number; length: number }

/** What a reader of the HTML part sees, for a preview. `text` is exactly `plainOf(html)`, the plain part that is sent. */
export function styledBody(html: string): { text: string; spans: Span[] } {
  const { text, marks } = styledOf(html);
  const spans = STYLES.flatMap((style) => {
    const found: Span[] = [];
    const has = (at: number) => at < marks.length && (marks.charCodeAt(at) & MARKS[style]) !== 0;
    for (let at = 0; at < marks.length; at += 1) {
      if (!has(at)) continue;
      const start = at;
      // The end of a line does not end a style that goes on after it.
      while (has(at + 1) || (text[at + 1] === '\n' && has(at + 2))) at += 1;
      found.push({ style, start, length: at + 1 - start });
    }
    return found;
  });
  return { text, spans: spans.sort((a, b) => a.start - b.start || b.length - a.length || STYLES.indexOf(a.style) - STYLES.indexOf(b.style)) };
}
