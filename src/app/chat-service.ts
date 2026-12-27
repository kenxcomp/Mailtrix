import { notImplemented } from '../domain/errors.ts';
import type { ChatServices } from './chat-services.ts';
import type { ServiceContext } from './service-context.ts';

export function chatService(_context: ServiceContext): ChatServices['chats'] {
  return {
    async add() { notImplemented('chat add'); },
    list: () => notImplemented('chat list'),
    set: () => notImplemented('chat set'),
    allow: () => notImplemented('chat allow'),
    revoke: () => notImplemented('chat revoke'),
    senders: () => notImplemented('chat senders'),
    enable: () => notImplemented('chat enable'),
    disable: () => notImplemented('chat disable'),
    async test() { return notImplemented('chat test'); },
    async remove() { notImplemented('chat remove'); },
  };
}
