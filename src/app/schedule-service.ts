import { notImplemented } from '../domain/errors.ts';
import type { HubServices } from './hub-services.ts';
import type { ServiceContext } from './service-context.ts';

export function scheduleService(_context: ServiceContext): HubServices['schedules'] {
  return {
    add: () => notImplemented('schedule add'), list: () => notImplemented('schedule list'), get: () => notImplemented('schedule show'),
    setEnabled: () => notImplemented('schedule enable'), remove: () => notImplemented('schedule remove'), run: () => notImplemented('schedule run'),
    preview: async () => notImplemented('schedule preview'),
  };
}
