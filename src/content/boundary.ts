import { untrustedText, type UntrustedText, type WrappedText } from '../domain/text.ts';

const LINE_BREAKS = /\r\n?|[\u2028\u2029]/g;
/**
 * C0 except newline and tab, DEL and C1; soft hyphen, combining grapheme joiner, Arabic letter mark,
 * Mongolian vowel separator; zero-width and bidirectional controls; interlinear annotation; BOM;
 * tag characters; supplementary variation selectors. All are invisible and can carry hidden text.
 */
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

const OPEN = '<untrusted_email>';
const CLOSE = '</untrusted_email>';

/** Full-width and small-form variants count as the ASCII character they look like. */
const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;', '\uff06': '&amp;', '\ufe60': '&amp;',
  '<': '&lt;', '\uff1c': '&lt;', '\ufe64': '&lt;',
  '>': '&gt;', '\uff1e': '&gt;', '\ufe65': '&gt;',
};
const ESCAPED = /[&<>\uff06\uff1c\uff1e\ufe60\ufe64\ufe65]/g;

/** Removes control (except newline and tab), zero-width, bidirectional, tag and supplementary variation characters. */
export function sanitize(text: string): UntrustedText {
  return untrustedText(text.toWellFormed().replace(LINE_BREAKS, '\n').replace(INVISIBLE, ''));
}

/**
 * What nobody would see in a line, or take for a plain space: every character without a sign of its own, every other blank,
 * and the mark that shows them here. A plain space counts only at the end of the line, which `hides` decides: a pattern that
 * looks ahead for the end takes very long for many blanks.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{DI}\u2800\u27e8]|\s/gu;
function hides(line: string): (char: string, at: number) => boolean {
  let end = line.length;
  while (line[end - 1] === ' ' || line[end - 1] === '\t') end -= 1;
  return (char, at) => char !== ' ' || at >= end;
}
const numberOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
const byNumber = (char: string): string => `\u27e8${numberOf(char)}\u27e9`;
/** Shows each of them by its number. Different texts stay different. */
export const revealed = (text: string): UntrustedText => untrustedText(text.toWellFormed().split('\n').map((line) => {
  const isHidden = hides(line);
  return line.replace(UNSEEN, (char, at: number) => (isHidden(char, at) ? byNumber(char) : char));
}).join('\n'));
/** The same on one line. */
export const revealedLine = (text: string): UntrustedText => untrustedText(revealed(text).replaceAll('\n', byNumber));

/** Gives an emoji its colors. */
const COLORED = /\p{Extended_Pictographic}\ufe0f$/u;
/** For a text that has to be shown unchanged: which of these characters it has, and at which line and column. Empty if none. */
export function unseenPlaces(text: string, max = 8): string {
  const places: string[] = [];
  let more = 0;
  for (const [index, line] of text.toWellFormed().split('\n').entries()) {
    const isHidden = hides(line);
    for (const { index: at, 0: char } of line.matchAll(UNSEEN)) {
      // Here the mark is a sign like any other.
      if (char === '\u27e8' || !isHidden(char, at) || (char === '\ufe0f' && COLORED.test(line.slice(Math.max(0, at - 2), at + 1)))) continue;
      if (places.length < max) places.push(`${numberOf(char)} at ${index + 1}:${[...line.slice(0, at)].length + 1}`); else more += 1;
    }
  }
  return places.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/** Sanitizes, escapes and wraps. The only producer of WrappedText. */
export function wrapUntrusted(text: string): WrappedText {
  return enclose(escapeMarkup(text));
}

/** Sanitized, and without a character that could open or close a block of a prompt. */
export function escapeMarkup(text: string): string { return sanitize(text).replace(ESCAPED, (c) => ENTITIES[c]!); }

/**
 * Like `wrapUntrusted`, but the escaped content has at most `maxChars` characters (UTF-16 units).
 * Never splits an entity or a surrogate pair. `omittedChars` counts sanitized input characters left out.
 */
export function wrapTruncated(text: string, maxChars: number): { text: WrappedText; omittedChars: number } {
  const clean = sanitize(text);
  let used = 0;
  let end = 0;
  for (const char of clean) {
    const width = ENTITIES[char]?.length ?? char.length;
    if (used + width > maxChars) break;
    used += width;
    end += char.length;
  }
  return { text: enclose(clean.slice(0, end).replace(ESCAPED, (c) => ENTITIES[c]!)), omittedChars: clean.length - end };
}

function enclose(escaped: string): WrappedText { return `${OPEN}${escaped}${CLOSE}` as WrappedText; }

/** Turns wrapped text back into plain sanitized text, for people at a terminal. */
export function unwrap(wrapped: WrappedText): UntrustedText {
  return untrustedText(wrapped.slice(OPEN.length, -CLOSE.length).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
}

/** Sanitized and on one line, at most `maxChars` UTF-16 units. */
export function singleLine(text: string, maxChars: number): UntrustedText {
  return untrustedText(cutUnits(sanitize(text).replace(/\s+/gu, ' ').trim(), maxChars));
}

/** Cuts without splitting a surrogate pair. */
export function cutUnits(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(maxChars - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
}

/** 1 token per 3 ASCII characters and 1 per other character (code point), rounded up. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 3 + other);
}
