import { validSection } from '../../app/validation.ts';
import { NO_SECTION } from '../../domain/contracts/settings.ts';
import { given } from '../args.ts';
import type { Command } from '../context.ts';
import { table } from '../format.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;

export const sectionCommands: Record<string, Command> = {
  'section add': {
    options: { id: text, title: text, position: text },
    async run(context, args) {
      const section = validSection({ id: args.required('id'), title: args.required('title'), ...given<{ position?: number }>({ position: args.number('position') }) });
      await context.withServices((services) => services.sections.add(section));
      context.done(`Added section ${section.id}. Fill it with: mailtrix section assign <subscription-id> ${section.id}`, section.id);
    },
  },
  'section list': {
    run(context) {
      const result = context.query((queries) => queries.list_digest_sections({}));
      context.print(result, table([
        ['ID', 'POSITION', 'TITLE', 'SUBSCRIPTIONS', 'UNREAD'],
        ...result.sections.map((s) => [s.id, s.position, s.title, s.subscription_count, s.unread_count]),
        [NO_SECTION, '-', '(no section)', result.unsorted.subscription_count, result.unsorted.unread_count],
      ]));
    },
  },
  'section rename': change((services, args) => services.sections.rename(args.positional(0), args.positional(1)), ['<id>', '<title>'], 'Section renamed.'),
  'section remove': change((services, args) => services.sections.remove(args.positional(0)), ['<id>'], 'Section removed.'),
  'section assign': change((services, args) => {
    const section = args.positional(1);
    services.sections.assign(args.positional(0), section === NO_SECTION ? null : section);
  }, ['<subscription-id>', '<section-id|none>'], 'Section assignment changed.'),
};
