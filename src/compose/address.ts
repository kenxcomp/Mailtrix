import { registrableDomain } from '../security/links.ts';

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The bare address, with its domain in lower case, or null. Preview, headers and envelope use this form only, so it has
 * no part that one of them could read differently: no name, comment, quoted part or address literal.
 */
export function parseAddress(text: string): string | null {
  const at = text.lastIndexOf('@');
  if (text.length > 254 || at < 1 || at > 64) return null;
  const domain = text.slice(at + 1).toLowerCase();
  if (!LOCAL.test(text.slice(0, at)) || !domain.split('.').every((label) => LABEL.test(label))) return null;
  return `${text.slice(0, at)}@${domain}`;
}

export const hostOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1).toLowerCase();
/** The domain that somebody registered, or the whole host if there is none. */
export const domainOf = (address: string): string => registrableDomain(hostOf(address)) ?? hostOf(address);
/** No known mail service tells addresses apart by their case. */
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
