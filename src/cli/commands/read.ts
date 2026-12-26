import type { Severity } from '../../domain/contracts/enums.ts';
import type { ToolInput } from '../../domain/contracts/schemas.ts';
import { given } from '../args.ts';
import type { Command } from '../context.ts';
import { digestText, messagesText, subscriptionsText, threadText } from '../format.ts';

const text = { type: 'string' } as const;
const PAGE = { account: text, limit: text, cursor: text };

/** Same queries and results as the MCP tools. The query validates the values. */
export const readCommands: Record<string, Command> = {
  unread: {
    options: { ...PAGE, 'min-severity': text },
    run(context, args) {
      const input = given<ToolInput<'list_unread'>>({
        account_id: args.text('account'), min_severity: args.text('min-severity') as Severity | undefined, limit: args.number('limit'), cursor: args.text('cursor'),
      });
      const result = context.query((queries) => queries.list_unread(input));
      context.print(result, messagesText(result));
    },
  },
  search: {
    positionals: ['<query>'], options: { ...PAGE, from: text, after: text, before: text },
    run(context, args) {
      const input = {
        query: args.positional(0),
        ...given<Partial<ToolInput<'search_emails'>>>({
          account_id: args.text('account'), from: args.text('from'), after: args.number('after'), before: args.number('before'), limit: args.number('limit'), cursor: args.text('cursor'),
        }),
      };
      const result = context.query((queries) => queries.search_emails(input));
      context.print(result, messagesText(result));
    },
  },
  thread: {
    positionals: ['<id>'], options: { 'max-tokens': text, 'include-quoted': { type: 'boolean' } },
    run(context, args) {
      const input = { thread_id: args.positional(0), include_quoted: args.flag('include-quoted'), ...given<{ max_tokens?: number }>({ max_tokens: args.number('max-tokens') }) };
      const result = context.query((queries) => queries.get_thread(input));
      context.print(result, threadText(result));
    },
  },
  digest: {
    options: { date: text, account: text, section: text },
    run(context, args) {
      const input = given<ToolInput<'get_digest'>>({ date: args.text('date'), account_id: args.text('account'), section: args.text('section') });
      const result = context.query((queries) => queries.get_digest(input));
      context.print(result, digestText(result));
    },
  },
  subscriptions: {
    options: { ...PAGE, section: text },
    run(context, args) {
      const input = given<ToolInput<'list_subscriptions'>>({ account_id: args.text('account'), section: args.text('section'), limit: args.number('limit'), cursor: args.text('cursor') });
      const result = context.query((queries) => queries.list_subscriptions(input));
      context.print(result, subscriptionsText(result));
    },
  },
};
