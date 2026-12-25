import { sanitize } from '../../content/boundary.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Filter } from './filter.ts';

/** The trigram index cannot find anything shorter. */
const INDEXED_CHARS = 3;
const COLUMNS = ['m.subject', 'm.from_name', 'm.from_address', 'm.body_text'];

/** Every term of `query` must occur somewhere in the message. Operators and wildcards are plain text. */
export function addSearch(filter: Filter, query: string): void {
  // Stored text is sanitized, so the same characters must go from the query.
  const terms = sanitize(query).split(/\s+/u).filter((term) => term !== '');
  if (terms.length === 0) throw new MailtrixError('invalid_input', 'the query has no search terms');
  const indexed = terms.filter((term) => [...term].length >= INDEXED_CHARS);
  if (indexed.length > 0) {
    const match = indexed.map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND ');
    filter.add('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)', match);
  }
  for (const term of terms) if (!indexed.includes(term)) addContains(filter, COLUMNS, term);
}

export function addSender(filter: Filter, text: string): void {
  const wanted = sanitize(text).trim();
  if (wanted === '') throw new MailtrixError('invalid_input', 'the sender filter is empty');
  addContains(filter, ['m.from_name', 'm.from_address'], wanted);
}

/** `LIKE` ignores case only for ASCII, so other letters are tried in both cases. */
function addContains(filter: Filter, columns: string[], text: string): void {
  const patterns = [...new Set([text, text.toLowerCase(), text.toUpperCase()])].map((form) => `%${form.replace(/[\\%_]/g, '\\$&')}%`);
  const conditions = columns.flatMap((column) => patterns.map(() => `${column} LIKE ? ESCAPE '\\'`));
  filter.add(conditions.join(' OR '), ...columns.flatMap(() => patterns));
}
