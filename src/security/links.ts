import { domainToUnicode } from 'node:url';
import { getDomain, parse } from 'tldts';
import type { SignalCode } from '../domain/contracts/enums.ts';
import type { ParsedLink } from '../domain/types.ts';

const HARMLESS_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
/** Endings that are real top-level domains but usually name a file when written without a path. */
const FILE_LIKE = new Set(['zip', 'mov', 'md', 'py', 'sh', 'rs', 'pl', 'ps', 'ai', 'so', 'app', 'cc', 'java', 'cab']);
/** RFC 2606 names, not in the public suffix list. */
const RESERVED = new Set(['test', 'example']);

export function registrableDomain(host: string): string | null { return getDomain(host, { allowPrivateDomains: true }); }

export function linkSignals(link: ParsedLink): SignalCode[] {
  // Browsers drop these characters inside an address.
  const href = link.href.replace(/[\t\n\r]/g, '').trim();
  const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(href)?.[1]?.toLowerCase();
  // `host:port` without a scheme looks like one. Only a dot or `localhost` tells it from `javascript:1/...`.
  if (scheme && !HARMLESS_SCHEMES.has(scheme) && !/^(localhost|[\w-]*\.[\w.-]*):\d+(\/|$)/i.test(href)) return ['link_scheme'];
  if (scheme === 'mailto:' || scheme === 'tel:' || href === '' || href.startsWith('#')) return [];
  const url = URL.parse(scheme?.startsWith('http') ? href : `http://${href.replace(/^[\\/]{2}/, '')}`);
  const host = url?.hostname ?? /^(?:https?:)?[\\/]*(?:[^\\/?#@]*@)?([^\\/?#:]+)/i.exec(href)?.[1]?.toLowerCase() ?? '';
  // A relative address goes nowhere in a mail.
  if (!scheme && !href.startsWith('//') && registrableDomain(host) === null) return [];

  const codes: SignalCode[] = [];
  if (parse(host).isIp) codes.push('link_ip_host');
  if (url ? url.username !== '' || url.password !== '' : /^https?:[\\/]*[^\\/?#]*@/i.test(href)) codes.push('link_credentials');
  if (isHomograph(host)) codes.push('link_homograph');
  const target = registrableDomain(host) ?? host;
  if (visibleDomains(link.text).some((domain) => domain !== target)) codes.push('link_mismatch');
  return codes;
}

/** Registrable domains that the link text shows to the reader. */
function visibleDomains(text: string): string[] {
  const found: string[] = [];
  for (const raw of text.normalize('NFKC').replaceAll('。', '.').split(/[\s<>()[\]{}"'“”‘’，、；|]+/u)) {
    const token = raw.replace(/^[^\p{L}\p{N}]+|[.,;:!?…]+$/gu, '');
    if (/^https?:\/\//i.test(token)) {
      const host = URL.parse(token)?.hostname;
      if (host) found.push(registrableDomain(host) ?? host);
      continue;
    }
    // An address such as help@example.com names a mailbox, not a destination.
    const host = /^((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})(?=[:/?#]|$)/u.exec(token)?.[1];
    if (!host) continue;
    const ascii = URL.parse(`http://${host}`)?.hostname ?? host.toLowerCase();
    const info = parse(ascii, { allowPrivateDomains: true });
    if (info.domain === null) continue;
    const ending = ascii.slice(ascii.lastIndexOf('.') + 1);
    // Without a path or `www.`, only a real ending tells a domain from a file name or a missing space.
    const bare = host.length === token.length && !/^www\./i.test(host);
    if (bare && (FILE_LIKE.has(ending) || !(info.isIcann || info.isPrivate || RESERVED.has(ending)))) continue;
    found.push(info.domain);
  }
  return found;
}

const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Cherokee', 'Coptic', 'Georgian', 'Hebrew', 'Arabic', 'Thai', 'Devanagari', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo']
  .map((name) => ({ name, pattern: new RegExp(`\\p{Script=${name}}`, 'u') }));
/** East Asian names mix these with Latin letters legitimately. */
const EAST_ASIAN = new Set(['Latin', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo']);
/** Cyrillic and Greek letters that look like Latin ones. */
const LOOKALIKE = /^[\d-]*[асеорхуіјѕһԁԛԝӏьгвмтнкαορνικυτχεγωϲϳ\d-]+$/u;

/** One label that mixes scripts, or is written only in letters that imitate Latin ones. */
export function isHomograph(host: string): boolean {
  const unicode = domainToUnicode(host) || host;
  const labels = unicode.split('.');
  return labels.some((label, index) => {
    if (/^[\u0000-\u007f]*$/.test(label)) return false;
    const scripts = SCRIPTS.filter((s) => s.pattern.test(label)).map((s) => s.name);
    if (scripts.length > 1 && !scripts.every((s) => EAST_ASIAN.has(s))) return true;
    const underLatin = index < labels.length - 1 && /^[a-z]+$/.test(labels.at(-1)!);
    return underLatin && (scripts[0] === 'Cyrillic' || scripts[0] === 'Greek') && LOOKALIKE.test(label);
  });
}
