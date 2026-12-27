import type { ExecutorDeps } from '../actions/executor.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { createKenotexItems } from '../kenotex/client.ts';
import type { KenotexOptions } from '../kenotex/connection.ts';
import { createMailWriters } from './mail-writers.ts';
import type { AuditActor } from '../storage/audit.ts';
import type { ServiceContext } from './service-context.ts';

export const kenotexOptions = ({ kenotexDir, redactor, timings }: Pick<ServiceContext, 'kenotexDir' | 'redactor' | 'timings'>): KenotexOptions => ({ dir: kenotexDir, redactor, timeoutMs: timings.kenotexTimeoutMs ?? LIMITS.kenotexTimeoutMs });

/** What approving needs. A command has all of it in its `ServiceContext`, the daemon makes its own. */
export type ApprovingContext = Pick<ServiceContext, 'home' | 'db' | 'now' | 'credentials' | 'tokens' | 'http' | 'clock' | 'timings' | 'pacers' | 'kenotexDir' | 'redactor'> & Pick<ExecutorDeps, 'checkpoint'>;
/** On whose word a request is carried out. `assertAlive` throws once this process may not write any more. */
export interface Approver { actor: Extract<AuditActor, 'cli' | 'chat'>; assertAlive?: () => void }

/** The executor of whoever approves. `defaultTimeoutMs` is that of the kind of work. */
export function createExecutorPorts(context: ApprovingContext, { actor, assertAlive }: Approver, defaultTimeoutMs: number): ExecutorDeps {
  const { home, db, now, checkpoint, timings } = context;
  return {
    home, db, now, checkpoint, actor, ...(assertAlive ? { assertAlive } : {}), timeoutMs: timings.operationTimeoutMs ?? defaultTimeoutMs,
    writers: createMailWriters(context), kenotex: createKenotexItems(kenotexOptions(context)),
  };
}
