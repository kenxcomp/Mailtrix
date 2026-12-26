import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { LookupAddress } from 'node:dns';

const NOT_PUBLIC_V4 = ranges('ipv4', [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24',
  '192.168.0.0/16', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]);
/** Benchmarking. Proxies on this computer answer names with these addresses ("fake IP"), so a name may resolve to one. */
const FAKE_IP = ranges('ipv4', ['198.18.0.0/15']);
const GLOBAL_V6 = ranges('ipv6', ['2000::/3']);
const NOT_PUBLIC_V6 = ranges('ipv6', ['2001::/23', '2001:db8::/32', '2002::/16']);
/** Forms that lead to the IPv4 address in their last 32 bits: mapped and NAT64. */
const EMBEDS_V4 = [[0, 0, 0, 0, 0, 0xffff], [0x64, 0xff9b, 0, 0, 0, 0]];

function ranges(family: 'ipv4' | 'ipv6', list: string[]): BlockList {
  const block = new BlockList();
  for (const range of list) {
    const [net, prefix] = range.split('/') as [string, string];
    block.addSubnet(net, Number(prefix), family);
  }
  return block;
}

/** Whether a channel may connect to this address (plan 2, section 6.8). `resolved`: it is the answer for a name. */
export function isPublicAddress(address: string, resolved: boolean): boolean {
  // A zone names an interface of this computer.
  if (address.includes('%')) return false;
  switch (isIP(address)) {
    case 4: return !NOT_PUBLIC_V4.check(address) && (resolved || !FAKE_IP.check(address));
    case 6: {
      const embedded = embeddedV4(address);
      if (embedded !== null) return isPublicAddress(embedded, resolved);
      return GLOBAL_V6.check(address, 'ipv6') && !NOT_PUBLIC_V6.check(address, 'ipv6');
    }
    default: return false;
  }
}

function embeddedV4(address: string): string | null {
  // The URL parser turns every spelling into hexadecimal groups.
  const [head = '', tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const groups = (text: string | undefined) => (text ? text.split(':').map((group) => Number.parseInt(group, 16)) : []);
  const [front, back] = [groups(head), groups(tail)];
  const all = [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
  if (!EMBEDS_V4.some((prefix) => prefix.every((group, index) => all[index] === group))) return null;
  return [all[6]! >> 8, all[6]! & 0xff, all[7]! >> 8, all[7]! & 0xff].join('.');
}

/** The literal address of a URL without brackets, or null for a name. */
export function literalAddress(url: URL): string | null {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return isIP(host) === 0 ? null : host;
}

/**
 * Resolves for the socket itself, so the checked address is the one it connects to. Every answer must pass. `refused`
 * is called before the lookup fails.
 */
export function guardedLookup(lookup: LookupFunction, refused: () => void): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, answer) => {
      if (error) { callback(error, ''); return; }
      const addresses = answer as unknown as LookupAddress[];
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address, true))) {
        refused();
        callback(new Error('address refused'), '');
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}
