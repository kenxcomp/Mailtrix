import { QUOTE_MARK } from '../approval/preview.ts';

/** Room for the mark, also where a terminal draws it two columns wide, and for the cursor. */
const MARK_COLUMNS = 4;

/**
 * Repeats the mark of foreign text where such a line would otherwise be wrapped by the terminal: the rest of it could look
 * like a line of Mailtrix. `columns` is undefined where the width is not known, and then nothing is changed.
 */
export function fitToWidth(text: string, columns: number | undefined): string {
  if (columns === undefined) return text;
  const room = Math.max(8, columns - MARK_COLUMNS);
  return text.split('\n').flatMap((line) => (line.startsWith(QUOTE_MARK) ? pieces(line.slice(QUOTE_MARK.length), room).map((piece) => QUOTE_MARK + piece) : [line])).join('\n');
}

function pieces(line: string, room: number): string[] {
  const found: string[] = [];
  let piece = '';
  let used = 0;
  for (const char of line) {
    // Never less than what a terminal needs. A character that is really narrower only makes the line shorter.
    const width = char === '\t' ? 8 : char.codePointAt(0)! < 0x7f ? 1 : 2;
    if (used + width > room) { found.push(piece); piece = ''; used = 0; }
    piece += char;
    used += width;
  }
  return [...found, piece];
}
