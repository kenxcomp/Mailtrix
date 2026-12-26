import { toReceiptResult } from '../../app/read/write-rows.ts';
import type { KenotexItemInput } from '../../app/write-services.ts';
import { given, usage } from '../args.ts';
import type { Command } from '../context.ts';
import { plainLine, table } from '../format.ts';
import { requestText } from '../format-writes.ts';
import { assertTerminal } from '../secret-input.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;

export const kenotexCommands: Record<string, Command> = {
  'kenotex enable': {
    options: { category: text, account: { type: 'string', multiple: true } },
    async run(context, args) {
      const categoryId = args.required('category');
      const accountIds = args.list('account') ?? [];
      if (accountIds.length === 0) throw usage('missing option: --account');
      // macOS may ask whether Mailtrix may read the files of Kenotex, and only a person can answer.
      assertTerminal();
      const { identity, category } = await context.withServices((services) => services.kenotex.enable({ categoryId, accountIds }));
      context.done(`Enabled for ${accountIds.join(', ')}.\nKenotex: ${plainLine(identity)}\nCategory for todos: ${plainLine(category.name)} (${category.id})\nRequests that were made before cannot be approved any more.`);
    },
  },
  'kenotex disable': change((services) => services.kenotex.disable(), [], 'Kenotex is off. What was created there stays.'),
  'kenotex status': {
    async run(context) {
      const status = await context.withServices((services) => services.kenotex.status());
      context.print(status, status.enabled
        ? `Enabled for ${status.accounts.join(', ') || 'no account'}.\nKenotex: ${plainLine(status.identity!)}\nCategory for todos: ${plainLine(status.category!.name)} (${status.category!.id})` : 'Off.');
    },
  },
  'kenotex categories': {
    async run(context) {
      const categories = await context.withServices((services) => services.kenotex.categories());
      context.print({ categories }, categories.length === 0 ? 'No categories.' : table([['ID', 'NAME'], ...categories.map(({ id, name }) => [id, name])]));
    },
  },
  'kenotex propose': {
    positionals: ['<message-id>'], options: { kind: text, title: text, deadline: text, start: text, end: text },
    async run(context, args) {
      const kind = args.text('kind');
      if (kind !== undefined && kind !== 'todo' && kind !== 'event') throw usage('--kind must be one of: todo, event');
      const input = given<KenotexItemInput>({ kind, title: args.text('title'), deadline: args.text('deadline'), start: args.text('start'), end: args.text('end') });
      const receipt = await context.withServices((services) => services.kenotex.propose(args.positional(0), input));
      context.print(toReceiptResult(receipt), requestText(receipt));
    },
  },
};
