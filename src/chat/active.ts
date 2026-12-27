import type { Span } from './styled-body.ts';

/** What a client turns into something to press: an address, a mention, a tag, a command, or a number that could be one of a phone. */
const ACTIVE = /:\/\/|@|[\p{L}\p{N}]\.\p{L}{2}|(?<![\p{L}\p{N}/])[#$/][\p{L}\p{N}_]/u;
const NUMBER = /\+?\d(?:[ ().-]{0,2}\d){5,}/g;

/** The places of a text that have to stand in fixed width, so that a press on them does nothing. Changes no character. */
export function activeSpans(text: string): Span[] {
  const found: Span[] = [];
  for (const { index, 0: word } of text.matchAll(/\S+/g)) if (ACTIVE.test(word)) found.push({ style: 'code', start: index, length: word.length });
  for (const { index, 0: digits } of text.matchAll(NUMBER)) found.push({ style: 'code', start: index, length: digits.length });
  return found;
}
