import { toHistoryResult, toInstructionResult } from '../../app/read/hub-rows.ts';
import { sanitize } from '../../content/boundary.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { Command } from '../context.ts';
import { editText } from '../editor.ts';
import { historyText, problemText } from '../format-hub.ts';
import { readText } from '../secret-input.ts';

export const instructionCommands: Record<string, Command> = {
  'instructions show': {
    options: { revision: { type: 'string' } },
    async run(context, args) {
      const result = toInstructionResult(await context.withServices((services) => services.instructions.show(args.text('revision'))));
      if (result.problem !== null) context.note(problemText(result.problem, result.revision));
      context.print(result, sanitize(result.content).replace(/\n$/, ''));
    },
  },
  'instructions set-stdin': {
    async run(context) {
      // Line ends of Windows and a byte order mark do not count, so only the service can say what is too long.
      const text = await readText('the instructions', 2 * LIMITS.instructionsMaxBytes);
      const { revision } = await context.withServices((services) => services.instructions.set(text));
      context.done(`Revision ${revision} is in force.`, revision);
    },
  },
  'instructions edit': {
    async run(context) {
      const before = await context.withServices((services) => services.instructions.show());
      if (before.problem !== null) context.note(problemText(before.problem, before.revision));
      const stored = await editText(before.content, context.env, context.json ? 'stderr' : 'inherit', (text) => context.withServices((services) => services.instructions.set(text, { origin: 'edit', basedOn: before.sha256 })));
      if (stored === null) context.done('Nothing was changed.', before.revision ?? undefined);
      else context.done(`Revision ${stored.revision} is in force.`, stored.revision);
    },
  },
  'instructions history': {
    async run(context) {
      const result = toHistoryResult(await context.withServices((services) => services.instructions.history()));
      context.print(result, historyText(result));
    },
  },
  'instructions rollback': {
    positionals: ['<rev>'],
    async run(context, args) {
      const { revision } = await context.withServices((services) => services.instructions.rollback(args.positional(0)));
      context.done(`Revision ${revision} is in force, with the text of revision ${args.positional(0)}.`, revision);
    },
  },
};
