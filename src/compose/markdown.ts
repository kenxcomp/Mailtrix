import { notImplemented } from '../domain/errors.ts';

/** Markdown of the user, an agent or a model as clean HTML, without the document around it. `invalid_input` if the allowlist would still change it, or for a result that is too large. */
export function renderMarkdown(_text: string): string { return notImplemented('Markdown'); }
