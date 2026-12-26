import type { ExecutorDeps } from '../actions/executor.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { createKenotexItems } from '../kenotex/client.ts';
import type { KenotexOptions } from '../kenotex/connection.ts';
import { GmailPacers } from '../providers/gmail/pacing.ts';
import { createMailWriters } from './mail-writers.ts';
import type { ServiceContext } from './service-context.ts';

export const kenotexOptions = ({ kenotexDir, redactor, timings }: Pick<ServiceContext, 'kenotexDir' | 'redactor' | 'timings'>): KenotexOptions => ({ dir: kenotexDir, redactor, timeoutMs: timings.kenotexTimeoutMs ?? LIMITS.kenotexTimeoutMs });

/** The executor of an approving command, which acts as `cli`. */
export function createExecutorPorts(context: ServiceContext): ExecutorDeps {
  const { db, now, checkpoint, timings } = context;
  return {
    db, now, checkpoint, actor: 'cli', timeoutMs: timings.operationTimeoutMs ?? LIMITS.operationTimeoutMs,
    writers: createMailWriters({ ...context, pacers: new GmailPacers(context.clock) }), kenotex: createKenotexItems(kenotexOptions(context)),
  };
}
