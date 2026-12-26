import { createEngine, type Engine, type EngineDeps, type RunReport } from '../app/engine.ts';
import { tryLock } from '../app/lock.ts';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';

/** Runs until `stop` aborts. Only one process per home may sync. */
export function runDaemon(deps: EngineDeps, stop: AbortSignal): Promise<void> {
  return withEngine(deps, async (engine) => {
    await engine.start();
    deps.logger?.log('info', 'daemon.started');
    if (!stop.aborted) await new Promise((resolve) => stop.addEventListener('abort', resolve, { once: true }));
    deps.logger?.log('info', 'daemon.stopping');
  });
}

/** One full pass over every enabled account. */
export function syncOnce(deps: EngineDeps): Promise<RunReport> {
  return withEngine(deps, (engine) => engine.runOnce({ force: true }));
}

async function withEngine<T>(deps: EngineDeps, use: (engine: Engine) => Promise<T>): Promise<T> {
  const lock = tryLock(deps.home, HOME_FILES.daemonLock);
  if (!lock) throw new MailtrixError('daemon_running', 'a Mailtrix daemon or sync is already running for this home');
  try {
    const engine = await createEngine({ ...deps, holdsDaemonLock: true });
    try { return await use(engine); } finally { await engine.stop(); }
  } finally {
    lock.release();
  }
}
