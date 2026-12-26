import type { AddressObject, HeaderLines, Headers } from 'mailparser';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { UntrustedText } from '../domain/text.ts';
import type { AuthenticationResultsHeader, ParsedMessage } from '../domain/types.ts';
import { sanitize, singleLine } from './boundary.ts';
import type { ParsedMail } from './message.ts';
import { readPriority } from './priority.ts';

const MAX_ADDRESSES = 200;
const MAX_ADDRESS_CHARS = 1000;
const MAX_NAME_CHARS = 1000;
const MAX_SUBJECT_CHARS = 4000;
const MAX_ID_CHARS = 998;
const MAX_AUTH_HEADERS = 50;

type HeaderFields = Pick<ParsedMail, 'messageIdHeader' | 'references' | 'inReplyTo' | 'subject' | 'fromName' | 'fromAddress' | 'replyToAddress'
  | 'to' | 'cc' | 'sentAt' | 'authenticationResults' | 'list' | 'isBulk' | 'priority'>;

/** `decoded` has decoded words and parsed addresses, `lines` the raw header lines, topmost first. */
export function readHeaders(decoded: Headers, lines: HeaderLines): HeaderFields {
  const raw = (name: string): string[] => lines.filter((l) => l.key === name).map((l) => unfold(l.line));
  const from = addresses(decoded.get('from'))[0];
  const fromName = from?.name ? singleLine(from.name, MAX_NAME_CHARS) : null;
  const fromAddress = addressOf(from);
  const inReplyTo = messageIds(raw('in-reply-to').join(' ')).at(-1) ?? null;
  const listed = [...new Set(messageIds(raw('references').join(' ')))];
  const references = [...new Set([...listed, ...(inReplyTo === null ? [] : [inReplyTo])])];
  const subject = decoded.get('subject');
  const isBulk = lines.some((l) => l.key === 'list-id' || l.key === 'list-unsubscribe')
    || raw('precedence').some((v) => /^(bulk|list|junk)$/i.test(v.trim()));
  return {
    messageIdHeader: messageIds(raw('message-id')[0] ?? '')[0] ?? null,
    references: references.slice(-LIMITS.refsPerMessage),
    inReplyTo: inReplyTo !== null && listed.slice(-LIMITS.refsPerMessage).includes(inReplyTo) ? null : inReplyTo,
    subject: singleLine(typeof subject === 'string' ? subject : '', MAX_SUBJECT_CHARS),
    fromName: fromName === '' ? null : fromName, fromAddress,
    replyToAddress: addressOf(addresses(decoded.get('reply-to'))[0]),
    to: addressList(decoded.get('to')), cc: addressList(decoded.get('cc')),
    sentAt: readDate(raw('date')[0]),
    authenticationResults: raw('authentication-results').slice(0, MAX_AUTH_HEADERS).map(readAuthenticationResults),
    list: isBulk ? readList(raw('list-id')[0], raw('list-unsubscribe').length > 0, decoded, fromAddress, fromName) : null,
    isBulk, priority: readPriority(raw),
  };
}

/** The value of a raw header line without its name and folding. */
function unfold(line: string): string { return line.slice(line.indexOf(':') + 1).replace(/\r?\n(?=[ \t])/g, '').trim(); }

interface Address { name: string; address: string }

function addresses(value: unknown): Address[] {
  const objects = (Array.isArray(value) ? value : value ? [value] : []) as AddressObject[];
  const result: Address[] = [];
  for (const { value: entries } of objects) {
    for (const entry of entries ?? []) {
      for (const one of entry.group ?? [entry]) {
        if (result.length >= MAX_ADDRESSES) return result;
        result.push({ name: one.name ?? '', address: one.address ?? '' });
      }
    }
  }
  return result;
}

function addressOf(entry: Address | undefined): UntrustedText | null {
  const address = singleLine(entry?.address ?? '', MAX_ADDRESS_CHARS);
  return address === '' ? null : address;
}
function addressList(value: unknown): UntrustedText[] { return addresses(value).map(addressOf).filter((a) => a !== null); }

function messageIds(value: string): string[] {
  return (sanitize(value).match(/<[^<>\s]{1,996}>/g) ?? []).filter((id) => id.length <= MAX_ID_CHARS);
}

/** The mail library puts the current time in place of an invalid date, so the raw value is read here. */
function readDate(value: string | undefined): Date | null {
  const date = new Date(value ? stripComments(value) : NaN);
  return Number.isNaN(date.getTime()) ? null : date;
}

function readList(listId: string | undefined, hasUnsubscribe: boolean, decoded: Headers, fromAddress: UntrustedText | null, fromName: UntrustedText | null): ParsedMessage['list'] {
  const inner = /<([^<>]+)>\s*$/.exec(listId ?? '')?.[1] ?? listId ?? '';
  const key = singleLine(inner, MAX_ADDRESS_CHARS).toLowerCase() || (fromAddress ?? '').toLowerCase();
  if (key === '') return null;
  const named = (decoded.get('list') as { id?: { name?: string } } | undefined)?.id?.name;
  const displayName = named ? singleLine(named, MAX_NAME_CHARS) : fromName;
  return { key: sanitize(key), displayName: displayName === '' ? null : displayName, hasUnsubscribe };
}

/** RFC 8601: `authserv-id; method=result (comment) property=value; ...`. */
export function readAuthenticationResults(value: string): AuthenticationResultsHeader {
  const segments = stripComments(value).split(';').map((s) => s.trim());
  // Some servers leave out the id and start with the first result.
  const named = !/^[\w-]+\s*=/.test(segments[0] ?? '');
  const results = segments.slice(named ? 1 : 0).flatMap((segment) => {
    const match = /^([\w-]+)(?:\s*\/\s*\d+)?\s*=\s*([\w-]+)/.exec(segment);
    return match ? [{ method: match[1]!.toLowerCase(), result: match[2]!.toLowerCase() }] : [];
  });
  return { authservId: named ? singleLine((segments[0] ?? '').split(/\s/)[0] ?? '', 255).toLowerCase() : '', results: results.slice(0, 50) };
}

/** Removes `(...)`, which may nest, outside quoted strings. */
function stripComments(value: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]!;
    if (char === '\\') { if (depth === 0) out += char + (value[i + 1] ?? ''); i += 1; continue; }
    if (char === '"' && depth === 0) quoted = !quoted;
    if (!quoted && char === '(') { depth += 1; continue; }
    if (!quoted && char === ')' && depth > 0) { depth -= 1; out += ' '; continue; }
    if (depth === 0) out += char;
  }
  return out;
}
