import { parse } from 'tldts';

const SEPARATORS = /[\s<>()[\]{}"'“”‘’，、；|│]+/u;
/** Any address with a scheme, not only of the web. */
const SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript):)/i;
const BARE = /^(?:www\.[^/?#:]+|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)(?=[:/?#]|$)/u;

/** Everything in the text that a mail program may turn into a link, each once. */
export function linksIn(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.split(SEPARATORS)) {
    const token = raw.replace(/^[^\p{L}\p{N}]+|[.,;:!?…*_]+$/gu, '');
    if (SCHEME.test(token)) { found.add(token); continue; }
    const host = BARE.exec(token)?.[0];
    if (host === undefined) continue;
    const { isIcann, isPrivate, domain } = parse(host, { allowPrivateDomains: true });
    // Without a path or `www.`, only a real ending tells a domain from a file name or a missing space.
    if (host.length < token.length || /^www\./i.test(host) ? domain !== null : isIcann === true || isPrivate === true) found.add(token);
  }
  return [...found];
}
