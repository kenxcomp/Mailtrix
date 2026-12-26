import { readFileSync, statSync } from 'node:fs';
import type { NewAccount, NewOAuthAccount } from '../../app/services.ts';
import { DEFAULT_PORTS } from '../../domain/contracts/cli.ts';
import { MAIL_PROVIDERS, type EgressPolicy, type OAuthProviderKind, type TlsMode } from '../../domain/contracts/enums.ts';
import { ICLOUD_PRESET } from '../../domain/contracts/settings.ts';
import { given, usage, type Args, type Options } from '../args.ts';

const MAX_CERT_BYTES = 1024 * 1024;
const text = { type: 'string' } as const;
const many = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;

const COMMON: Options = { provider: text, id: text, address: text, label: text, mailbox: many, 'trusted-authserv-id': many, 'poll-seconds': text, egress: text, llm: text };
const IMAP: Options = { username: text, preset: text, host: text, port: text, tls: text, 'trust-cert': text, 'password-stdin': flag };
const GMAIL: Options = { 'client-secret-stdin': flag, 'no-client-secret': flag };
const OUTLOOK: Options = { 'device-code': flag };

export const REAUTH_OPTIONS: Options = { 'no-browser': flag, ...GMAIL, ...OUTLOOK };
export const ADD_OPTIONS: Options = { ...COMMON, ...IMAP, ...REAUTH_OPTIONS, 'client-id': text, tenant: text };

const ACCEPTED: Record<(typeof MAIL_PROVIDERS)[number], Options> = {
  imap: { ...COMMON, ...IMAP },
  gmail: { ...COMMON, ...GMAIL, 'client-id': text, 'no-browser': flag },
  outlook: { ...COMMON, ...OUTLOOK, 'client-id': text, tenant: text, 'no-browser': flag },
};

/** The provider of a new account. An option that belongs to another provider is an error, not ignored. */
export function providerOf(args: Args): keyof typeof ACCEPTED {
  const provider = MAIL_PROVIDERS.find((known) => known === (args.text('provider') ?? 'imap'));
  if (provider === undefined) throw usage(`--provider must be one of: ${MAIL_PROVIDERS.join(', ')}`);
  refuseOthers(args, provider);
  return provider;
}

export function refuseOthers(args: Args, provider: keyof typeof ACCEPTED): void {
  const foreign = Object.keys(ADD_OPTIONS).find((name) => args.has(name) && !Object.hasOwn(ACCEPTED[provider], name));
  if (foreign !== undefined) throw usage(`--${foreign} is not possible for the provider ${provider}`);
}

const common = (args: Args) => given<Partial<Pick<NewAccount, 'label' | 'mailboxes' | 'trustedAuthservIds' | 'pollSeconds' | 'egressPolicy' | 'llmProfileId'>>>({
  label: args.text('label'), mailboxes: args.list('mailbox'), trustedAuthservIds: args.list('trusted-authserv-id'),
  pollSeconds: args.number('poll-seconds'), egressPolicy: args.text('egress') as EgressPolicy | undefined, llmProfileId: args.text('llm'),
});

export function newOAuthAccount(args: Args, provider: OAuthProviderKind): NewOAuthAccount {
  return {
    id: args.required('id'), provider, address: args.required('address'), clientId: args.required('client-id'),
    ...common(args), ...given<{ tenant?: string }>({ tenant: args.text('tenant') }),
  };
}

export function newImapAccount(args: Args): NewAccount {
  const preset = args.text('preset');
  if (preset !== undefined && preset !== 'icloud') throw usage('the only preset is icloud');
  const defaults = preset ? ICLOUD_PRESET : null;
  const id = args.required('id');
  const address = args.required('address');
  const host = args.text('host') ?? defaults?.host;
  if (host === undefined) throw usage('missing option: --host or --preset');
  const tlsMode = (args.text('tls') ?? defaults?.tlsMode ?? 'tls') as TlsMode;
  const cert = args.text('trust-cert');
  return {
    id, address, host, tlsMode, username: args.text('username') ?? address,
    port: args.number('port') ?? (args.text('tls') === undefined ? defaults?.port : undefined) ?? DEFAULT_PORTS[tlsMode] ?? DEFAULT_PORTS.tls,
    ...common(args), ...given<{ trustedCertPem?: string }>({ trustedCertPem: cert === undefined ? undefined : readCertificate(cert) }),
  };
}

export function readCertificate(path: string): string {
  try {
    if (statSync(path).size <= MAX_CERT_BYTES) return readFileSync(path, 'utf8');
  } catch { /* Reported below. */ }
  throw usage('the certificate file cannot be read');
}
