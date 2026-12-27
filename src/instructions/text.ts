import { notImplemented } from '../domain/errors.ts';

/** The block that goes into the system part of a question (plan 4A, section 6.1), or null if the text says nothing: only comments, headings and blank lines. */
export function instructionsBlock(_text: string): string | null { return notImplemented('the block of instructions'); }
