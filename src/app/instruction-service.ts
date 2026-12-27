import { notImplemented } from '../domain/errors.ts';
import type { HubServices } from './hub-services.ts';
import type { ServiceContext } from './service-context.ts';

export function instructionService(_context: ServiceContext): HubServices['instructions'] {
  return {
    show: () => notImplemented('instructions show'), set: () => notImplemented('instructions set'),
    history: () => notImplemented('instructions history'), rollback: () => notImplemented('instructions rollback'),
  };
}
