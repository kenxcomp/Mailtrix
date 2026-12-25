import { notImplemented } from '../domain/errors.ts';
import type { UntrustedText, WrappedText } from '../domain/text.ts';

/** Removes control (except newline and tab), zero-width, bidirectional, tag and supplementary variation characters. */
export function sanitize(_text: string): UntrustedText { return notImplemented('sanitize'); }
/** Sanitizes, escapes and wraps. The only producer of WrappedText. */
export function wrapUntrusted(_text: string): WrappedText { return notImplemented('wrapUntrusted'); }
/**
 * Like `wrapUntrusted`, but the escaped content has at most `maxChars` characters (UTF-16 units).
 * Never splits an entity or a surrogate pair. `omittedChars` counts sanitized input characters left out.
 */
export function wrapTruncated(_text: string, _maxChars: number): { text: WrappedText; omittedChars: number } {
  return notImplemented('wrapTruncated');
}
/** 1 token per 3 ASCII characters and 1 per other character (code point), rounded up. */
export function estimateTokens(_text: string): number { return notImplemented('estimateTokens'); }
