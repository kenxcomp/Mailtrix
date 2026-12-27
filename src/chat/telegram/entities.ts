import type { ChatMessage } from '../transport.ts';
import { flatSpans } from '../styles.ts';
import type { Style } from '../styled-body.ts';

/** `offset` and `length` count UTF-16 units, as strings do here. */
export interface TelegramEntity { type: string; offset: number; length: number }
const TYPES: Record<Style, string> = { bold: 'bold', italic: 'italic', strikethrough: 'strikethrough', code: 'code', quote: 'blockquote' };

/** Text and styles apart. Nothing is escaped, and nothing in the text is read as markup. */
export function telegramMessage(message: ChatMessage): { text: string; entities: TelegramEntity[] } {
  let text = '';
  const entities: TelegramEntity[] = [];
  for (const [index, block] of message.entries()) {
    if (index > 0) text += '\n';
    const offset = text.length;
    text += block.text.toWellFormed();
    if (block.text === '') continue;
    if (block.kind === 'code') entities.push({ type: 'pre', offset, length: block.text.length });
    else for (const { style, start, length } of flatSpans(block.text, block.spans ?? [])) entities.push({ type: TYPES[style], offset: offset + start, length });
  }
  return { text, entities };
}
