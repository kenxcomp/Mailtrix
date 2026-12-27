import { parse } from 'tldts';
import { shownHosts } from '../security/links.ts';
import { domainOf, sameAddress } from './address.ts';
import { documentLinks } from './html.ts';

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

/** Links of an HTML part whose text names another place than the one that they open, as `text (address)`. */
export const misleadingLinks = (html: string): string[] =>
  [...new Set(documentLinks(html).filter(({ text, href }) => (href.startsWith('mailto:') ? misleadsAboutAddress(text, href.slice('mailto:'.length)) : misleadsAboutHost(text, href))).map(({ text, href }) => `${text} (${href})`))];

const ADDRESS = /[^\s<>()[\]{}"'“”‘’，、；;:,|]+@[\p{L}\p{N}](?:[\p{L}\p{N}.-]*[\p{L}\p{N}])?/gu;
const addressesIn = (text: string): string[] => (text.normalize('NFKC').match(ADDRESS) ?? []);
const bareHost = (host: string): string => host.toLowerCase().replace(/^www\./, '');

function misleadsAboutHost(text: string, href: string): boolean {
  const target = bareHost(URL.parse(href)?.hostname ?? '');
  return shownHosts(text).some((host) => bareHost(host) !== target) || addressesIn(text).some((address) => domainOf(address) !== domainOf(`@${target}`));
}
function misleadsAboutAddress(text: string, target: string): boolean {
  return addressesIn(text).some((address) => !sameAddress(address, target)) || shownHosts(text).some((host) => domainOf(`@${host}`) !== domainOf(target));
}
