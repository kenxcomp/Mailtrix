import { notImplemented } from '../../domain/errors.ts';
import type { Command } from '../context.ts';

const text = { type: 'string' } as const;

export const instructionCommands: Record<string, Command> = {
  'instructions show': { options: { revision: text }, run: async () => notImplemented('instructions show') },
  'instructions set-stdin': { run: async () => notImplemented('instructions set-stdin') },
  'instructions edit': { run: async () => notImplemented('instructions edit') },
  'instructions history': { run: async () => notImplemented('instructions history') },
  'instructions rollback': { positionals: ['<rev>'], run: async () => notImplemented('instructions rollback') },
};
