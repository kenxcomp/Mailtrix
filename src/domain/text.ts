declare const untrusted: unique symbol;
declare const wrapped: unique symbol;
declare const prompt: unique symbol;

/** Text that came from mail, a mail server or a model. Never show it to a model or agent as is. */
export type UntrustedText = string & { readonly [untrusted]: true };
/** Produced only by `src/content/boundary.ts`. */
export type WrappedText = string & { readonly [wrapped]: true };
/** Produced only by `src/triage/prompt.ts`, which accepts mail content only as WrappedText. */
export type PromptText = string & { readonly [prompt]: true };

export function untrustedText(value: string): UntrustedText { return value as UntrustedText; }
