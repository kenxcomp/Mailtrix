import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import type { ImapAccountConfig } from '../../domain/types.ts';

/**
 * Plan section 6.3. A stored certificate replaces the system roots for its account. The host name must
 * match unless the server presents exactly a stored certificate, so a self-signed one works without
 * ever turning verification off.
 */
export function tlsOptions(account: Pick<ImapAccountConfig, 'host' | 'trustedCertPem'>): tls.ConnectionOptions {
  const base = { minVersion: 'TLSv1.2', rejectUnauthorized: true } as const;
  if (account.trustedCertPem === null) return base;
  const stored = account.trustedCertPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const fingerprints = new Set(stored.map((pem) => new X509Certificate(pem).fingerprint256));
  return {
    ...base, ca: stored, allowPartialTrustChain: true,
    checkServerIdentity: (_name, certificate) => (fingerprints.has(certificate.fingerprint256) ? undefined : tls.checkServerIdentity(account.host, certificate)),
  };
}
