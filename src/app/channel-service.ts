import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';

export function channelService(_context: ServiceContext): Services['channels'] {
  const todo = (): never => notImplemented('notification channels');
  return { add: async () => todo(), list: todo, update: todo, setEnabled: todo, remove: async () => todo(), test: async () => todo() };
}
