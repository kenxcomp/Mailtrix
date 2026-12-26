import type { RuleAction, RuleMatch } from '../../domain/contracts/schemas.ts';
import { given, usage } from '../args.ts';
import type { Command } from '../context.ts';
import { table } from '../format.ts';
import { askAtTerminal } from '../secret-input.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;

export const rulebookCommands: Record<string, Command> = {
  'rule add': {
    options: { name: text, match: text, action: text, position: text },
    async run(context, args) {
      const rule = {
        name: args.required('name'), match: json(args.required('match'), '--match') as RuleMatch, action: json(args.required('action'), '--action') as RuleAction,
        ...given<{ position?: number }>({ position: args.number('position') }),
      };
      const id = await context.withServices((services) => services.rules.addConfirmed(rule, ({ text }) => askAtTerminal(text)));
      context.done(`Added rule ${id}.`, id);
    },
  },
  'rule list': {
    run(context) {
      const result = context.query((queries) => queries.list_rules({}));
      context.print(result, result.rules.length === 0 ? 'No rules.' : table([
        ['ID', 'POSITION', 'ENABLED', 'NAME', 'MATCH', 'ACTION'],
        ...result.rules.map((r) => [r.id, r.position, r.enabled ? 'yes' : 'no', r.name, JSON.stringify(r.match), JSON.stringify(r.action)]),
      ]));
    },
  },
  'rule enable': change((services, args) => services.rules.enableConfirmed(args.positional(0), ({ text }) => askAtTerminal(text)), ['<id>'], 'Rule enabled.'),
  'rule disable': change((services, args) => services.rules.setEnabled(args.positional(0), false), ['<id>'], 'Rule disabled.'),
  'rule remove': change((services, args) => services.rules.remove(args.positional(0)), ['<id>'], 'Rule removed.'),
  'pref add': {
    positionals: ['<text>'],
    async run(context, args) {
      const id = await context.withServices((services) => services.preferences.add(args.positional(0)));
      context.done(`Added preference ${id}.`, id);
    },
  },
  'pref list': {
    run(context) {
      const result = context.query((queries) => queries.list_rules({}));
      context.print(result, result.preferences.length === 0 ? 'No preferences.' : table([['ID', 'TEXT'], ...result.preferences.map((p) => [p.id, p.text])]));
    },
  },
  'pref remove': change((services, args) => services.preferences.remove(args.positional(0)), ['<id>'], 'Preference removed.'),
};

function json(value: string, option: string): unknown {
  try { return JSON.parse(value); } catch { throw usage(`${option} must be JSON`); }
}
