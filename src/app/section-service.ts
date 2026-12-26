import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { Services } from './services.ts';

export function sectionService(_context: ServiceContext): Services['sections'] {
  const todo = (): never => notImplemented('digest sections');
  return { add: todo, list: todo, rename: todo, remove: todo, assign: todo };
}
