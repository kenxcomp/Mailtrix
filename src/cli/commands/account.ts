import { validAccount, validOAuthAccount } from '../../app/validation.ts';
import type { Services } from '../../app/services.ts';
import type { EgressPolicy, OAuthProviderKind } from '../../domain/contracts/enums.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { usage, type Args } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { AccountFailure } from '../exit-code.ts';
import { table, time } from '../format.ts';
import { ADD_OPTIONS, newImapAccount, newOAuthAccount, providerOf, REAUTH_OPTIONS, refuseOthers } from './account-options.ts';
import { checkLoginOptions, withLogin } from './oauth-login.ts';

export const accountCommands: Record<string, Command> = {
  'account add': {
    options: ADD_OPTIONS,
    async run(context, args) {
      const provider = providerOf(args);
      const id = await (provider === 'imap' ? addImap(context, args) : addOAuth(context, args, provider));
      context.done(`Added account ${id}. Check it with: mailtrix account test ${id}`, id);
    },
  },
  'account reauth': {
    positionals: ['<id>'], options: REAUTH_OPTIONS,
    async run(context, args) {
      const id = args.positional(0);
      checkLoginOptions(args);
      await context.withServices(async (services) => {
        const account = findAccount(services, id);
        if (account.provider === 'imap') throw usage('this account uses a password; run mailtrix account set-password');
        refuseOthers(args, account.provider);
        await withLogin(context, args, id, (login) => services.accounts.reauth(id, login));
      });
      context.done(`Account ${id} is logged in again.`);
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
    positionals: ['<id>'], options: { 'password-stdin': { type: 'boolean' } },
    async run(context, args) {
      const id = args.positional(0);
      await context.withServices(async (services) => {
        if (findAccount(services, id).provider !== 'imap') throw usage(`this account has no password; run mailtrix account reauth ${id}`);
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
  'account remove': change((services, args) => services.accounts.remove(args.positional(0)), ['<id>'], 'Account removed, with its stored mail and its stored login.'),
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

async function addImap(context: CommandContext, args: Args): Promise<string> {
  const account = newImapAccount(args);
  // Before the prompt, so that nobody types a password for nothing.
  validAccount(account);
  if (args.text('preset') === 'icloud') context.note('iCloud needs an app-specific password. Create one at account.apple.com under Sign-In and Security.');
  const password = await context.secret(args.flag('password-stdin'), `Password for ${account.id}: `, '--password-stdin');
  await context.withServices((services) => services.accounts.add(account, password));
  return account.id;
}

async function addOAuth(context: CommandContext, args: Args, provider: OAuthProviderKind): Promise<string> {
  const account = newOAuthAccount(args, provider);
  checkLoginOptions(args);
  validOAuthAccount(account);
  await context.withServices((services) => withLogin(context, args, account.id, (login) => services.accounts.addOAuth(account, login)));
  return account.id;
}

function findAccount(services: Services, id: string) {
  const account = services.accounts.list().find((a) => a.id === id);
  if (!account) throw new MailtrixError('not_found', 'no such account');
  return account;
}
