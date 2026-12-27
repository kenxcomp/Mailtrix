import type { Draft, OriginalSelection } from '../../app/write-services.ts';
import type { Services } from '../../app/services.ts';
import type { Args } from '../args.ts';
import type { Command, CommandContext } from '../context.ts';
import { attachmentLines } from '../format-writes.ts';
import { parsePlace, parsePlaces } from '../positions.ts';

/** The attachments of a draft. Only a person at the command line can name a local file. */
export const draftFileCommands: Record<string, Command> = {
  'draft attach': files(['<id>', '<file>...'], (services, args) => services.drafts.attach(args.positional(0), args.rest(1))),
  'draft detach': files(['<id>', '<n>'], (services, args) => services.drafts.detach(args.positional(0), parsePlace(args.positional(1)))),
  'draft attach-original': files(['<id>', '[all|<n,...>]'], (services, args) => services.drafts.attachOriginal(args.positional(0), selectionOf(args.rest(1)[0]))),
};

const selectionOf = (value: string | undefined): OriginalSelection | undefined => (value === undefined ? undefined : parsePlaces(value));

function files(positionals: readonly string[], run: (services: Services, args: Args) => Draft | Promise<Draft>): Command {
  return {
    positionals,
    async run(context: CommandContext, args) {
      const draft = await context.withServices((services) => run(services, args));
      context.done([draft.attachments.length === 0 ? 'The draft has no attachments.' : 'The draft has these attachments:', ...attachmentLines(draft.attachments), 'Requests that exist already keep what they had.'].join('\n'));
    },
  };
}
