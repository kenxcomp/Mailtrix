import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function auditService(_context: ServiceContext): WriteServices['audit'] {
  const todo = () => notImplemented('audit');
  return { list: todo, verify: todo };
}
