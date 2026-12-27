import { Worker } from 'node:worker_threads';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import { unreadableMessage, type ParsedMail } from './message.ts';
import type { ParseJob, ParseReply } from './parse-worker.ts';

export interface ContentParser {
  /**
   * Never rejects because of the content: a timeout, crash or malformed source gives `status: 'failed'`
   * with whatever headers could be read safely. `complete` is false when the source was cut.
   */
  parse(source: Uint8Array, options: { complete: boolean }): Promise<ParsedMail>;
  /**
   * The bytes of these attachments, by their place in the list that `parse` makes of the same source, or of all. In the
   * worker as well. Rejects if a place does not exist or the source cannot be read.
   */
  extract(source: Uint8Array, positions: readonly number[] | 'all', limits: { files: number; bytes: number }): Promise<ExtractedFile[]>;
  close(): Promise<void>;
}
/** `filename` and `mimeType` as `parse` stores them. */
export interface ExtractedFile { position: number; filename: string | null; mimeType: string; bytes: Uint8Array }

const START_TIMEOUT_MS = 30_000;
const HEAP_LIMIT_MB = 256;
/** `.ts` when run from source, `.js` from `dist`. */
const WORKER_URL = new URL(`./parse-worker${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url);

/** One worker thread, replaced after a timeout. `timeoutMs` starts when parsing starts. */
export function createContentParser(options: { timeoutMs?: number } = {}): ContentParser {
  const timeoutMs = options.timeoutMs ?? LIMITS.parseTimeoutMs;
  let worker: Promise<Worker> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let nextId = 1;
  const closing = new AbortController();
  const closed = () => new MailtrixError('conflict', 'the parser was closed');

  const launch = (): Promise<Worker> => {
    const forget = () => { if (worker === starting) worker = null; };
    const starting = startWorker();
    starting.then((started) => started.once('exit', forget), forget);
    return starting;
  };

  const parse = async (source: Uint8Array, complete: boolean): Promise<ParsedMail> => {
    if (closing.signal.aborted) throw closed();
    const current = await (worker ??= launch());
    if (closing.signal.aborted) throw closed();
    const { message, alive } = await runJob(current, { id: nextId++, source, complete }, timeoutMs, closing.signal);
    if (!alive) { worker = null; await current.terminate(); }
    // Stopping the daemon must not make a healthy message look unreadable.
    if (closing.signal.aborted) throw closed();
    return message;
  };

  return {
    parse(source, { complete }) {
      const result = queue.then(() => parse(source, complete));
      queue = result.catch(() => {});
      return result;
    },
    extract: async () => notImplemented('attachments of an original'),
    async close() {
      closing.abort();
      const current = await worker?.catch(() => null);
      worker = null;
      await current?.terminate();
      await queue;
    },
  };
}

function startWorker(): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { resourceLimits: { maxOldGenerationSizeMb: HEAP_LIMIT_MB }, env: {}, stdout: true, stderr: true });
    // Timers keep the process alive while there is work. An idle worker must not.
    worker.unref();
    const fail = () => { clearTimeout(timer); void worker.terminate(); reject(new MailtrixError('protocol_error', 'the parser could not be started')); };
    const timer = setTimeout(fail, START_TIMEOUT_MS);
    worker.once('error', fail);
    worker.once('message', () => {
      clearTimeout(timer);
      worker.off('error', fail);
      // Every failure ends the worker, and `exit` is what the callers watch.
      worker.on('error', () => {});
      resolve(worker);
    });
  });
}

function runJob(worker: Worker, job: ParseJob, timeoutMs: number, signal: AbortSignal): Promise<{ message: ParsedMail; alive: boolean }> {
  return new Promise((resolve) => {
    let message = unreadableMessage();
    const finish = (alive: boolean) => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('exit', onExit);
      signal.removeEventListener('abort', onExit);
      resolve({ message, alive });
    };
    const onExit = () => finish(false);
    const onMessage = (reply: ParseReply) => {
      if (reply.kind === 'ready' || reply.id !== job.id) return;
      message = reply.message;
      if (reply.kind === 'done') finish(true);
    };
    const timer = setTimeout(onExit, timeoutMs);
    worker.on('message', onMessage);
    worker.on('exit', onExit);
    signal.addEventListener('abort', onExit, { once: true });
    worker.postMessage(job);
  });
}
