import { SECURITY_LEVELS, SIGNAL_CODES, SIGNAL_LEVELS, type SecurityLevel, type SignalCode } from '../domain/contracts/enums.ts';
import type { SecurityAnalyzer } from '../domain/ports.ts';
import type { ParsedMessage, SecuritySignals } from '../domain/types.ts';
import { attachmentSignals } from './attachments.ts';
import { linkSignals, registrableDomain } from './links.ts';
import { threatOf } from './threat.ts';

const AUTH_METHODS = new Set(['spf', 'dkim', 'dmarc']);
const AUTH_FAILURES = new Set(['fail', 'hardfail', 'softfail']);

/** Works on the parsed message alone: opens no link, resolves no name, runs nothing. */
export function createStaticSecurityAnalyzer(): SecurityAnalyzer {
  return {
    analyze(message, context) {
      const found = new Set<SignalCode>();
      // A failure counts from any header: claiming one gains a sender nothing.
      if (message.authenticationResults.some((h) => h.results.some((r) => AUTH_METHODS.has(r.method) && AUTH_FAILURES.has(r.result)))) found.add('auth_fail');
      const verifiedAuthentication = verified(message, context.trustedAuthservIds);
      if (!verifiedAuthentication.some((r) => AUTH_METHODS.has(r.method))) found.add('auth_unverified');
      for (const link of message.links) for (const code of linkSignals(link)) found.add(code);
      for (const attachment of message.attachments) for (const code of attachmentSignals(attachment)) found.add(code);
      if (replyToMismatch(message)) found.add('reply_to_mismatch');
      if (nameShowsOtherAddress(message)) found.add('display_name_spoof');
      if (message.hiddenTextRemoved) found.add('hidden_text');
      if (message.unchecked === 'content') found.add('content_unchecked');
      if (message.unchecked === 'attachments') found.add('attachments_unchecked');
      const codes = SIGNAL_CODES.filter((code) => found.has(code));
      const level = levelOf(codes);
      return { level, codes, verifiedAuthentication, threat: threatOf({ level, codes }) };
    },
  };
}

function levelOf(codes: SignalCode[]): SecurityLevel {
  if (codes.includes('auth_fail') && (codes.includes('link_mismatch') || codes.includes('display_name_spoof'))) return 'high';
  const rank = Math.max(0, ...codes.map((code) => SECURITY_LEVELS.indexOf(SIGNAL_LEVELS[code])));
  return SECURITY_LEVELS[rank]!;
}

/** The topmost trusted header decides per method: a server adds its own header above everything it received. */
function verified(message: ParsedMessage, trustedIds: string[]): SecuritySignals['verifiedAuthentication'] {
  const trusted = new Set(trustedIds.map((id) => id.toLowerCase()));
  const results = new Map<string, string>();
  for (const header of message.authenticationResults) {
    if (!trusted.has(header.authservId.toLowerCase())) continue;
    for (const { method, result } of header.results) if (!results.has(method)) results.set(method, result);
  }
  return [...results].map(([method, result]) => ({ method, result }));
}

const domainOf = (address: string): string => {
  const host = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return registrableDomain(host) ?? host;
};

function replyToMismatch({ fromAddress, replyToAddress }: ParsedMessage): boolean {
  return fromAddress !== null && replyToAddress !== null && domainOf(fromAddress) !== domainOf(replyToAddress);
}

function nameShowsOtherAddress({ fromName, fromAddress }: ParsedMessage): boolean {
  const shown = (fromName ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}.-]{1,255}/gu) ?? [];
  return shown.map((a) => a.replace(/[.-]+$/, '')).some((address) => address.includes('.', address.indexOf('@')) && address !== fromAddress?.toLowerCase());
}
