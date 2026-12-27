import { linksIn } from '../compose/links.ts';
import { cutUnits, sanitize } from '../content/boundary.ts';
import { LIMITS } from '../domain/contracts/limits.ts';

/** Where something was taken out. Never empty, so that what stood around it cannot grow together into something new. */
const LINK = '[link]';
const REMOVED = '[...]';
const SCHEME = /\b[a-z][a-z0-9+.-]*:\/\/\S+|\b(?:mailto|tel|data|javascript):\S+/giu;
/** Only the program writes such a line. */
const LIKE_CODE_LINE = /^.*\bto\s+confirm\b.*\banswer\b.*$/gimu;
const SPEAKS_OF_CODES = /code|confirm/iu;
const HEX_WORD = /(?<![\p{L}\p{N}])[0-9a-f]{6}(?![\p{L}\p{N}])/giu;

/**
 * The text of a model as a chat may show it (invariant I-35, plan 4B, section 6.6): no address of the web, and nothing that
 * looks like a preview or a code. What could still be pressed is put into fixed width by the one who shows it. Pure.
 */
export function filterReply(text: string): string {
  let clean = sanitize(text).normalize('NFKC').replace(SCHEME, LINK);
  for (const link of linksIn(clean).sort((a, b) => b.length - a.length)) if (!link.includes('@')) clean = clean.replaceAll(link, LINK);
  clean = clean.replace(LIKE_CODE_LINE, REMOVED);
  const from = clean.search(SPEAKS_OF_CODES);
  if (from >= 0) clean = clean.slice(0, from) + clean.slice(from).replace(HEX_WORD, REMOVED);
  return cutUnits(clean.trim(), LIMITS.chatReplyMaxChars) || REMOVED;
}
