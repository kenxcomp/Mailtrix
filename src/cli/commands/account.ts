import { readFileSync, statSync } from 'node:fs';
import { validAccount } from '../../app/validation.ts';
import type { NewAccount, Services } from '../../app/services.ts';
import { DEFAULT_PORTS } from '../../domain/contracts/cli.ts';
import type { EgressPolicy, TlsMode } from '../../domain/contracts/enums.ts';
import { ICLOUD_PRESET } from '../../domain/contracts/settings.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { given, usage, type Args } from '../args.ts';
import type { Command } from '../context.ts';
import { AccountFailure } from '../exit-code.ts';
import { table, time } from '../format.ts';

const MAX_CERT_BYTES = 1024 * 1024;
const text = { type: 'string' } as const;
const many = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;
const PASSWORD = { 'password-stdin': flag };

export const accountCommands: Record<string, Command> = {
  'account add': {
    options: {
      id: text, address: text, label: text, username: text, preset: text, host: text, port: text, tls: text, mailbox: many, 'trust-cert': text,
      'trusted-authserv-id': many, 'poll-seconds': text, egress: text, llm: text, ...PASSWORD,
    },
    async run(context, args) {
      const account = newAccount(args);
      // Before the prompt, so that nobody types a password for nothing.
      validAccount(account);
      if (args.text('preset') === 'icloud') context.note('iCloud needs an app-specific password. Create one at account.apple.com under Sign-In and Security.');
      const password = await context.secret(args.flag('password-stdin'), `Password for ${account.id}: `, '--password-stdin');
      await context.withServices((services) => services.accounts.add(account, password));
      context.done(`Added account ${account.id}. Check it with: mailtrix account test ${account.id}`, account.id);
    },
  },
  'account list': {
    run(context) {
      const result = context.query((queries) => queries.list_accounts({}));
      context.print(result, result.accounts.length === 0 ? 'No accounts.' : table([
        ['ID', 'LABEL', 'STATE', 'UNREAD', 'LAST SYNC'],
        ...result.accounts.map((a) => [a.id, a.label, a.state, a.unread_count, a.last_success_at === null ? 'never' : time(a.last_success_at)]),
      ]));
    },
  },
  'account test': {
    positionals: ['<id>'],
    async run(context, args) {
      const id = args.positional(0);
      await context.withServices(async (services) => {
        try {
          await services.accounts.test(id);
        } catch (error) {
          if (error instanceof MailtrixError && error.code !== 'not_found') throw new AccountFailure(error.code, error.safeMessage);
          throw error;
        }
      });
      context.done(`Account ${id} works.`);
    },
  },
  'account set-password': {
    positionals: ['<id>'], options: PASSWORD,
    async run(context, args) {
      const id = args.positional(0);
      await context.withServices(async (services) => {
        if (!services.accounts.list().some((a) => a.id === id)) throw new MailtrixError('not_found', 'no such account');
        await services.accounts.setPassword(id, await context.secret(args.flag('password-stdin'), `New password for ${id}: `, '--password-stdin'));
      });
      context.done('Password changed.');
    },
  },
  'account set-policy': {
    positionals: ['<id>', '<policy>'],
    async run(context, args) {
      await context.withServices((services) => services.accounts.setPolicy(args.positional(0), args.positional(1) as EgressPolicy));
      context.done('Policy changed.');
    },
  },
  'account resume': change((services, args) => services.accounts.resume(args.positional(0)), ['<id>'], 'Account resumed.'),
  'account remove': change((services, args) => services.accounts.remove(args.positional(0)), ['<id>'], 'Account removed, with its stored mail and its password.'),
  'account mailbox add': change((services, args) => services.accounts.addMailbox(args.positional(0), args.positional(1)), ['<id>', '<path>'], 'Mailbox added.'),
  'account mailbox remove': change((services, args) => services.accounts.removeMailbox(args.positional(0), args.positional(1)), ['<id>', '<path>'], 'Mailbox removed.'),
};

/** A command that calls one service method and reports success. */
export function change(call: (services: Services, args: Args) => void | Promise<void>, positionals: readonly string[], text: string): Command {
  return {
    positionals,
    async run(context, args) {
      await context.withServices((services) => call(services, args));
      context.done(text);
    },
  };
}

function newAccount(args: Args): NewAccount {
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
    ...given<Partial<NewAccount>>({
      label: args.text('label'), mailboxes: args.list('mailbox'), trustedCertPem: cert === undefined ? undefined : readCertificate(cert),
      trustedAuthservIds: args.list('trusted-authserv-id'), pollSeconds: args.number('poll-seconds'), egressPolicy: args.text('egress') as EgressPolicy | undefined, llmProfileId: args.text('llm'),
    }),
  };
}

function readCertificate(path: string): string {
  try {
    if (statSync(path).size <= MAX_CERT_BYTES) return readFileSync(path, 'utf8');
  } catch { /* Reported below. */ }
  throw usage('the certificate file cannot be read');
}
