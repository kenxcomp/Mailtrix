import { notImplemented } from '../domain/errors.ts';

/**
 * Writes HTML anew from the allowlist of plan 4A, section 6.6. Applied to its own result it changes nothing. Pure, and
 * used by the MCP process too.
 */
export function cleanHtml(_html: string): string { return notImplemented('the HTML allowlist'); }

/** The complete document that is sent, made of one piece of clean HTML or several. */
export function htmlDocument(_content: string): string { return notImplemented('the HTML document'); }

/** Whether a stored HTML part is a document of `htmlDocument` whose content the allowlist would not change. */
export function isCleanDocument(_html: string): boolean { return notImplemented('the check of an HTML part'); }

/** The plain part of a message, a pure function of its HTML part. Every link target is written out. */
export function plainOf(_html: string): string { return notImplemented('the plain part'); }
