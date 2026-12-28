import { STYLES, type Span, type Style } from './styled-body.ts';

/** Runs of one style that no longer meet a run in fixed width, because neither service allows one inside of the other. */
export function flatSpans(text: string, spans: readonly Span[]): Span[] {
  const styles = new Uint8Array(text.length);
  for (const { style, start, length } of spans) for (let at = Math.max(0, start); at < Math.min(text.length, start + length); at += 1) styles[at]! |= 1 << STYLES.indexOf(style);
  const code = 1 << STYLES.indexOf('code');
  const runs = (style: Style): Span[] => {
    const bit = 1 << STYLES.indexOf(style);
    const has = (at: number) => at < text.length && (styles[at]! & bit) !== 0 && (style === 'code' || (styles[at]! & code) === 0);
    const found: Span[] = [];
    for (let at = 0; at < text.length; at += 1) {
      if (!has(at)) continue;
      const start = at;
      while (has(at + 1)) at += 1;
      found.push({ style, start, length: at + 1 - start });
    }
    return found;
  };
  return STYLES.flatMap(runs).sort((a, b) => a.start - b.start || b.length - a.length);
}
