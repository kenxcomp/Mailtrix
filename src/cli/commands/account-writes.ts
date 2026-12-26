import type { SmtpSettings, WritePolicyChange } from '../../app/write-services.ts';
import type { MailProviderKind, OAuthProviderKind, TlsMode } from '../../domain/contracts/enums.ts';
import type { SentCopyMode, SpecialFolder, WritePolicy } from '../../domain/contracts/writes.ts';
import { given, usage } from '../args.ts';
import type { Command } from '../context.ts';
import { plainLine } from '../format.ts';
import { askAtTerminal } from '../secret-input.ts';
import { change } from './account.ts';
import { readCertificate } from './account-options.ts';
import { checkLoginOptions, withLogin } from './oauth-login.ts';

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;

export const accountWriteCommands: Record<string, Command> = {
  'account set-write-policy': {
    positionals: ['<id>', '<policy>'], options: { 'device-code': flag, 'no-browser': flag },
    async run(context, args) {
      const [id, policy] = [args.positional(0), args.positional(1) as WritePolicy];
      checkLoginOptions(args);
      const result = await context.withServices(async (services) => {
        const account = services.accounts.list().find((a) => a.id === id);
        const option = ['device-code', 'no-browser'].find((name) => args.flag(name));
        if (account && option !== undefined && (account.provider === 'imap' || (option === 'device-code' && account.provider !== 'outlook'))) throw usage(`--${option} is not possible for the provider ${account.provider}`);
        const confirm = ({ text }: { text: string }) => askAtTerminal(text);
        let changed: WritePolicyChange | undefined;
        await withLogin(context, args, id, async (login) => { changed = await services.accounts.setWritePolicy(id, policy, { confirm, login }); });
        return { ...changed!, provider: account!.provider };
      });
      context.done(policyText(id, result));
    },
  },
  'account set-smtp': {
    positionals: ['<id>'], options: { preset: text, host: text, port: text, tls: text, username: text, 'trust-cert': text, 'sent-copy': text },
    async run(context, args) {
      const cert = args.text('trust-cert');
      const settings = given<SmtpSettings>({
        preset: args.text('preset') as 'icloud' | undefined, host: args.text('host'), port: args.number('port'), tlsMode: args.text('tls') as TlsMode | undefined, username: args.text('username'),
        trustedCertPem: cert === undefined ? undefined : readCertificate(cert), sentCopy: args.text('sent-copy') as SentCopyMode | undefined,
      });
      await context.withServices((services) => services.accounts.setSmtp(args.positional(0), settings));
      context.done('The login at the mail server works. The settings are stored, and nothing was sent.');
    },
  },
  'account set-folder': change((services, args) => {
    const path = args.positional(2);
    return services.accounts.setFolder(args.positional(0), args.positional(1) as SpecialFolder, path === 'auto' ? null : path);
  }, ['<id>', '<folder>', '<path|auto>'], 'Folder changed.'),
};

/** Where the user withdraws what was agreed to at the login. */
const CONSENT_PAGES: Record<OAuthProviderKind, string> = {
  gmail: 'https://myaccount.google.com/connections', outlook: 'https://account.live.com/consent/Manage, or https://myapps.microsoft.com for a work or school account',
};

function policyText(id: string, { from, to, folders, missingFolders, tokenIsWider, provider }: WritePolicyChange & { provider: MailProviderKind }): string {
  const found = Object.entries(folders).map(([name, folder]) => `  ${name}: ${plainLine(folder.path)}`);
  return [
    from === to ? `The write policy of ${id} is ${to}, as before.` : `The write policy of ${id} is now ${to}. It was ${from}.`,
    ...(found.length > 0 ? ['Folders:', ...found] : []),
    ...(missingFolders.length > 0 ? [`Not known: ${missingFolders.join(', ')}. Set one with: mailtrix account set-folder ${id} <folder> <path>`] : []),
    ...(tokenIsWider && provider !== 'imap' ? [
      `The stored login still allows more than this policy. Mailtrix does not use that. To store a narrower login, run: mailtrix account reauth ${id}`,
      `The provider may keep the wider consent beyond that. You can withdraw it at ${CONSENT_PAGES[provider]}. Log in again afterwards.`,
    ] : []),
  ].join('\n');
}
