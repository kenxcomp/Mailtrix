import { notImplemented } from '../domain/errors.ts';

export const STYLES = ['bold', 'italic', 'strikethrough', 'code', 'quote'] as const;
export type Style = (typeof STYLES)[number];
/** `start` and `length` count UTF-16 units of the text. */
export interface Span { style: Style; start: number; length: number }

/** What a reader of the HTML part sees, for a preview. `text` is exactly `plainOf(html)`, the plain part that is sent. */
export function styledBody(_html: string): { text: string; spans: Span[] } { return notImplemented('styled previews'); }
