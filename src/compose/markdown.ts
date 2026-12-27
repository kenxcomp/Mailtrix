import MarkdownIt from 'markdown-it';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { safeHref } from './html-allowlist.ts';
import { cleanHtml } from './html.ts';

/** Quotes and lists in each other. What is deeper stays readable as text. */
const MAX_DEPTH = 30;

const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false, breaks: false });
// A link that is refused here stays as it was written.
markdown.validateLink = (url) => safeHref(url) !== null;
markdown.normalizeLink = (url) => safeHref(url) ?? url;

// The parser drops without a word what is nested too deeply for it.
markdown.block.ruler.before('table', 'too_deep', (state, startLine, endLine, silent) => {
  if (state.level < MAX_DEPTH) return false;
  if (silent) return true;
  state.push('paragraph_open', 'p', 1);
  const content = state.push('inline', '', 0);
  content.content = state.getLines(startLine, endLine, state.blkIndent, false).trim();
  content.children = [];
  content.map = [startLine, endLine];
  state.push('paragraph_close', 'p', -1);
  state.line = endLine;
  return true;
});

const { rules, renderInlineAsText } = { rules: markdown.renderer.rules, renderInlineAsText: markdown.renderer.renderInlineAsText.bind(markdown.renderer) };
// Nothing is loaded: a picture becomes a link to it, or its text inside of another link.
rules['image'] = (tokens, index, options, env) => {
  const token = tokens[index]!;
  const href = String(token.attrGet('src') ?? '');
  if (tokens.slice(0, index).findLast(({ type }) => type === 'link_open' || type === 'link_close')?.type === 'link_open') return markdown.utils.escapeHtml(renderInlineAsText(token.children ?? [], options, env));
  return `<a href="${markdown.utils.escapeHtml(href)}">${markdown.utils.escapeHtml(renderInlineAsText(token.children ?? [], options, env) || href)}</a>`;
};
for (const cell of ['th', 'td'] as const) {
  rules[`${cell}_open`] = (tokens, index) => {
    const align = /^text-align:(left|center|right)$/.exec(String(tokens[index]!.attrGet('style') ?? ''))?.[1];
    return align === undefined ? `<${cell}>` : `<${cell} align="${align}">`;
  };
}

/** Markdown of the user, an agent or a model as clean HTML, without the document around it. `invalid_input` if the allowlist would still change it, or for a result that is too large. */
export function renderMarkdown(text: string): string {
  if (Buffer.byteLength(text) > LIMITS.draftBodyMaxBytes) throw new MailtrixError('invalid_input', 'the text is too long');
  const html = cleanHtml(rendered(text));
  if (Buffer.byteLength(html) > LIMITS.messageHtmlMaxBytes) throw new MailtrixError('invalid_input', 'the text is too long as HTML');
  if (cleanHtml(html) !== html) throw new MailtrixError('invalid_input', 'the text cannot be written as clean HTML');
  return html;
}

function rendered(text: string): string {
  try {
    return markdown.render(text);
  } catch (error) {
    // Pictures in the text of pictures are read one in the other.
    if (error instanceof RangeError) throw new MailtrixError('invalid_input', 'the text is nested too deeply');
    throw error;
  }
}
