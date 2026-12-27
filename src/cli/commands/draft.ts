import { toDraftResult, toDraftRow } from '../../app/read/write-rows.ts';
import type { Services } from '../../app/services.ts';
import type { NewDraft, RequestReceipt } from '../../app/write-services.ts';
import { CATEGORIES, type Category } from '../../domain/contracts/enums.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { BodyFormat, DraftKind, DraftTarget } from '../../domain/contracts/writes.ts';
import { given, usage, type Args } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { attachmentLines, draftsText, draftText, requestText } from '../format-writes.ts';
import { parsePlaces } from '../positions.ts';
import { readStdin } from '../secret-input.ts';
import { change } from './account.ts';
import { draftFileCommands } from './draft-files.ts';

const text = { type: 'string' } as const;
const many = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;

const bodyFromStdin = () => readStdin('the text', LIMITS.draftTextMaxBytes + 2);

export const draftCommands: Record<string, Command> = {
  'draft create': {
    options: { account: text, kind: text, message: text, to: many, cc: many, subject: text, 'body-stdin': flag, intent: text, 'no-quote': flag, save: text, format: text, attach: many, 'attach-original': text },
    async run(context, args) {
      if (args.flag('body-stdin') && args.has('intent')) throw usage('use either --body-stdin or --intent');
      const input: NewDraft = {
        accountId: args.required('account'), kind: oneOf('kind', ['reply', 'reply_all', 'forward', 'new'] satisfies DraftKind[], args.required('kind')),
        ...given<Partial<NewDraft>>({
          messageId: args.text('message'), to: args.list('to'), cc: args.list('cc'), subject: args.text('subject'), intent: args.text('intent'), includeQuote: args.flag('no-quote') ? false : undefined,
          saveTo: args.has('save') ? oneOf('save', ['local', 'provider'] satisfies DraftTarget[], args.required('save')) : undefined,
          body: args.flag('body-stdin') ? await bodyFromStdin() : undefined,
          bodyFormat: args.has('format') ? oneOf('format', ['plain', 'markdown'] satisfies BodyFormat[], args.required('format')) : undefined,
          attachOriginal: args.has('attach-original') ? parsePlaces(args.required('attach-original')) : undefined,
        }),
      };
      const draft = await context.withServices((services) => services.drafts.create(input, args.list('attach')));
      if (draft.fallbackReason !== null) context.note(`No model wrote the notes out (${draft.fallbackReason}). The text of the draft is the notes themselves.`);
      context.done([...(draft.attachments.length === 0 ? [] : ['Attached:', ...attachmentLines(draft.attachments)]), `Created draft ${draft.id}. Read it with: mailtrix draft show ${draft.id}`].join('\n'), draft.id);
    },
  },
  'draft list': {
    options: { account: text },
    async run(context, args) {
      const drafts = await context.withServices((services) => services.drafts.list(args.text('account')));
      const result = { drafts: drafts.map(toDraftRow), next_cursor: null };
      context.print(result, draftsText(result));
    },
  },
  'draft show': {
    positionals: ['<id>'],
    async run(context, args) {
      const result = toDraftResult(await context.withServices((services) => services.drafts.get(args.positional(0))));
      context.print(result, draftText(result));
    },
  },
  'draft update': {
    positionals: ['<id>'], options: { 'body-stdin': flag },
    async run(context, args) {
      if (!args.flag('body-stdin')) throw usage('missing option: --body-stdin');
      const body = await bodyFromStdin();
      await context.withServices((services) => services.drafts.update(args.positional(0), body));
      context.done('Draft changed. Requests that exist already keep the earlier text.');
    },
  },
  ...draftFileCommands,
  'draft save': change((services, args) => services.drafts.save(args.positional(0)), ['<id>'], 'The daemon, or the next mailtrix sync --once, saves the draft at the mail provider.'),
  'draft discard': change((services, args) => services.drafts.discard(args.positional(0)), ['<id>'], 'Draft discarded.'),
  'draft send': request((services, args) => services.drafts.send(args.positional(0)), ['<id>']),
  'mail label': request((services, args) => services.mail.label(args.positional(0), args.positional(1)), ['<message-id>', '<label>']),
  'mail archive': request((services, args) => services.mail.archive(args.positional(0)), ['<message-id>']),
  'mail quarantine': request((services, args) => services.mail.quarantine(args.positional(0)), ['<message-id>']),
  'mail move': request((services, args) => services.mail.move(args.positional(0), args.positional(1)), ['<message-id>', '<folder>']),
  'mail category': {
    positionals: ['<message-id>', '<category|reset>'],
    async run(context, args) {
      const category = args.positional(1);
      if (category !== 'reset' && !CATEGORIES.some((known) => known === category)) throw usage(`the category must be reset or one of: ${CATEGORIES.join(', ')}`);
      await context.withServices((services) => services.mail.setCategory(args.positional(0), category === 'reset' ? null : category as Category));
      context.done(category === 'reset' ? 'The message has the category of the model or your rules again.' : 'The message has your category. The mail provider does not see it.');
    },
  },
  'mail delete': { ...request((services, args) => services.mail.delete(args.positional(0), { permanent: args.flag('permanent') }), ['<message-id>']), options: { permanent: flag } },
};

/** A command that asks for something and changes nothing yet. */
function request(make: (services: Services, args: Args) => RequestReceipt | Promise<RequestReceipt>, positionals: readonly string[]): Command {
  return { positionals, run: async (context, args) => showReceipt(context, await context.withServices((services) => make(services, args))) };
}
export function showReceipt(context: CommandContext, receipt: RequestReceipt): void { context.done(requestText(receipt), receipt.approvalId); }

function oneOf<T extends string>(option: string, values: readonly T[], value: string): T {
  const found = values.find((known) => known === value);
  if (found === undefined) throw usage(`--${option} must be one of: ${values.join(', ')}`);
  return found;
}
