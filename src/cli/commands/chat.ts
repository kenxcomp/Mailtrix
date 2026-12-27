import { notImplemented } from '../../domain/errors.ts';
import type { Command } from '../context.ts';

const text = { type: 'string' } as const;
const list = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;
const later = (name: string, positionals: string[] = ['<id>'], options: NonNullable<Command['options']> = {}): Record<string, Command> => ({ [name]: { positionals, options, run: async () => notImplemented(name) } });

export const chatCommands: Record<string, Command> = {
  ...later('chat add', [], { id: text, kind: text, content: text, account: list, user: list, chat: list, channel: text, host: text, 'secrets-stdin': flag }),
  ...later('chat set', ['<id>'], { content: text, account: list }),
  ...later('chat allow', ['<id>'], { user: list, chat: list }),
  ...later('chat revoke', ['<id>'], { user: list, chat: list }),
  ...later('chat list', []), ...later('chat senders'), ...later('chat test', ['<id>'], { send: flag }), ...later('chat enable', ['<id>'], { discover: flag }), ...later('chat disable'), ...later('chat remove'),
  ...later('mail move', ['<message-id>', '<folder>']), ...later('mail category', ['<message-id>', '<category|reset>']),
};
