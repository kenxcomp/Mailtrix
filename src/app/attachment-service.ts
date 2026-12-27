import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

/** The files of a draft. Only the command line can name a local one. */
export function attachmentService(_context: ServiceContext): Pick<WriteServices['drafts'], 'attach' | 'detach' | 'attachOriginal'> {
  return {
    attach: async () => notImplemented('draft attach'), detach: () => notImplemented('draft detach'), attachOriginal: async () => notImplemented('draft attach-original'),
  };
}
