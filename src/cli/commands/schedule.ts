import { notImplemented } from '../../domain/errors.ts';
import type { Command } from '../context.ts';

const text = { type: 'string' } as const;
const many = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;

export const scheduleCommands: Record<string, Command> = {
  'schedule add': {
    options: {
      id: text, kind: text, cron: text, title: text, prompt: text, 'prompt-stdin': flag, timezone: text, account: many, channel: many, 'catch-up': text, 'unanswered-days': text, always: flag,
    },
    run: async () => notImplemented('schedule add'),
  },
  'schedule list': { run: async () => notImplemented('schedule list') },
  'schedule show': { positionals: ['<id>'], run: async () => notImplemented('schedule show') },
  'schedule enable': { positionals: ['<id>'], run: async () => notImplemented('schedule enable') },
  'schedule disable': { positionals: ['<id>'], run: async () => notImplemented('schedule disable') },
  'schedule run': { positionals: ['<id>'], options: { preview: flag }, run: async () => notImplemented('schedule run') },
  'schedule remove': { positionals: ['<id>'], run: async () => notImplemented('schedule remove') },
};
