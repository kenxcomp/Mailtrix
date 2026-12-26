import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function draftService(_context: ServiceContext): WriteServices['drafts'] {
  const todo = () => notImplemented('drafts');
  return { create: async () => todo(), list: todo, get: todo, update: todo, save: todo, discard: todo, send: todo };
}
