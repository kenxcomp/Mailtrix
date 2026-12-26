import { notImplemented } from '../domain/errors.ts';
import type { ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function approvalService(_context: ServiceContext): Pick<WriteServices, 'approvals' | 'mail'> {
  const todo = () => notImplemented('approvals');
  return {
    mail: { label: todo, archive: todo, quarantine: todo, delete: todo },
    approvals: { list: todo, show: todo, approve: async () => todo(), reject: todo },
  };
}
