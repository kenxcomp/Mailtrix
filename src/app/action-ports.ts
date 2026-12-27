import type { ExecutorDeps } from '../actions/executor.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { createKenotexItems } from '../kenotex/client.ts';
import type { KenotexOptions } from '../kenotex/connection.ts';
import { createMailWriters } from './mail-writers.ts';
import type { ServiceContext } from './service-context.ts';

export const kenotexOptions = ({ kenotexDir, redactor, timings }: Pick<ServiceContext, 'kenotexDir' | 'redactor' | 'timings'>): KenotexOptions => ({ dir: kenotexDir, redactor, timeoutMs: timings.kenotexTimeoutMs ?? LIMITS.kenotexTimeoutMs });

/** The executor of an approving command, which acts as `cli`. `defaultTimeoutMs` is that of the kind of work. */
export function createExecutorPorts(context: ServiceContext, defaultTimeoutMs: number): ExecutorDeps {
  const { home, db, now, checkpoint, timings } = context;
  return {
    home, db, now, checkpoint, actor: 'cli', timeoutMs: timings.operationTimeoutMs ?? defaultTimeoutMs,
    writers: createMailWriters(context), kenotex: createKenotexItems(kenotexOptions(context)),
  };
}
