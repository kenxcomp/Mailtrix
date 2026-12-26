import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function kenotexService(_context: ServiceContext): WriteServices['kenotex'] {
  const todo = () => notImplemented('kenotex');
  return { enable: async () => todo(), disable: todo, status: todo, categories: async () => todo(), propose: async () => todo() };
}
